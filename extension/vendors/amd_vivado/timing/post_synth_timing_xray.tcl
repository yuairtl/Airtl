# ==============================================================================
# post_synth_timing_xray.tcl — Clock-Domain-Aware Post-Synthesis Timing & Wide-Bus Gate
# ==============================================================================
# Usage (standalone batch):
#   vivado -mode batch -nojournal -nolog -source post_synth_timing_xray.tcl \
#     -tclargs <synth_or_opt.dcp> [margin_ratio] [logic_ratio] [strict_gate]
#
# Usage (inline inside a build Tcl right after synth_design / opt_design):
#   set argv [list "" 0.18 0.45 0]
#   source post_synth_timing_xray.tcl
#
# Audits 7 dimensions BEFORE place_design (100% project-agnostic):
#   1. Per-clock-domain T_clk budget (zero false alarms on slow clocks)
#   2. At-risk & high-speed path families (+ COMBO_DSP, CASC_CARRY, WIDE_MUXF)
#   3. Unpipelined DSP48E2 (MREG=0/PREG=0) & BRAM/URAM without OREG
#   4. Wide Dynamic Barrel-Shifter / Crossbar MUXF7/F8 cluster audit (>= 64 MUXF)
#   5. High-Fanout Non-Clock Net Functional Audit (FO >= 128: SEL/RAM_CTRL/CE/RST)
#   6. Wide-Bus Cross-Column Memory Cluster Audit (URAM288 >= 4, RAMB36E2 >= 8):
#      measures actual DIN width, front-end LUT mux layer, shared ADDR/WE/SEL fanout
#   7. Control Set summary
# ==============================================================================

set dcp_path     ""
set margin_ratio 0.15
set logic_ratio  0.45
set strict_gate  0

if {[info exists argv]} {
  if {[llength $argv] >= 1} { set dcp_path     [string trim [lindex $argv 0]] }
  if {[llength $argv] >= 2 && [lindex $argv 1] ne ""} { set margin_ratio [expr {double([lindex $argv 1])}] }
  if {[llength $argv] >= 3 && [lindex $argv 2] ne ""} { set logic_ratio  [expr {double([lindex $argv 2])}] }
  if {[llength $argv] >= 4 && [lindex $argv 3] ne ""} { set strict_gate  [expr {int([lindex $argv 3])}] }
}

if {$dcp_path ne ""} {
  set_param general.maxThreads 4
  open_checkpoint $dcp_path
}

proc _xray_norm {pin} {
  regsub -all {\[[0-9]+\]} $pin "[*]" s
  regsub -all {_rep[0-9_]*} $s "" s
  regsub -all {_replica[0-9_]*} $s "" s
  regsub -all {__[0-9]+} $s "" s
  return $s
}

proc _xray_parent {cell_name depth} {
  set parts [split $cell_name "/"]
  set n [llength $parts]
  if {$n <= $depth} { return [lindex $parts 0] }
  set end_idx [expr {$n - $depth - 1}]
  set p [join [lrange $parts 0 $end_idx] "/"]
  regsub -all {\[[0-9]+\]} $p "[*]" p
  return $p
}

puts "=============================================================================="
puts [format "POST-SYNTH TIMING & WIDE-BUS X-RAY | margin=%.2f*T_clk | logic=%.2f*T_clk | strict=%d" \
      $margin_ratio $logic_ratio $strict_gate]
puts "=============================================================================="

set gate_fail 0
set warn_cnt  0
set clks [get_clocks -quiet -filter {IS_GENERATED == 0 || IS_GENERATED == 1}]

puts "\n=== 1. PER-CLOCK-DOMAIN POST-SYNTH BUDGET AUDIT ==="
puts [format "  %-42s %7s %8s %8s %8s %6s %s" "Clock" "T(ns)" "ReqMrg" "WNS(ns)" "Log(ns)" "Lvls" "Status"]
puts "  ----------------------------------------------------------------------------------------------------"

set scan_clks [list]
foreach c $clks {
  set cname [get_property NAME $c]
  set per   [get_property -quiet PERIOD $c]
  if {$per eq "" || $per <= 0} { continue }
  set p [get_timing_paths -quiet -max_paths 1 -setup -from $c -to $c]
  if {[llength $p] == 0} { continue }
  set slk [get_property SLACK $p]
  set ld  [get_property DATAPATH_LOGIC_DELAY $p]
  set lvl [get_property LOGIC_LEVELS $p]
  set req_mrg [expr {$per * $margin_ratio}]
  set max_log [expr {$per * $logic_ratio}]

  set st "PASS"
  if {$slk < 0.0} {
    set st "FAIL_NEG_WNS"
    set gate_fail 1
    lappend scan_clks [list $c $per $req_mrg $max_log]
  } elseif {$ld > $max_log} {
    set st "WARN_LOGIC_HEAVY"
    set gate_fail 1
    lappend scan_clks [list $c $per $req_mrg $max_log]
  } elseif {$slk < $req_mrg} {
    set st "WARN_LOW_MARGIN"
    incr warn_cnt
    lappend scan_clks [list $c $per $req_mrg $max_log]
  } elseif {$per <= 8.0 && $slk < [expr {$per * 0.35}]} {
    # High-speed clock (>= 125 MHz) with <35% slack: still audit for CASC_CARRY / WIDE_MUXF traps
    lappend scan_clks [list $c $per $req_mrg $max_log]
  }
  puts [format "  %-42s %7.3f %8.3f %8.3f %8.3f %6d %s" \
        [string range $cname 0 41] $per $req_mrg $slk $ld $lvl $st]
}

puts "\n=== 2. PATH FAMILIES AUDIT (+ COMBO_DSP / CASC_CARRY / WIDE_MUXF) ==="
set dsp_unreg_cnt 0
set ram_nooreg_cnt 0
array set dsp_unreg_seen {}
array set ram_nooreg_seen {}

foreach entry $scan_clks {
  lassign $entry c per req_mrg max_log
  set cname [get_property NAME $c]
  set scan_thr [expr {($req_mrg * 1.6 > $per * 0.32) ? ($req_mrg * 1.6) : ($per * 0.32)}]
  puts "\n--- Clock: $cname (T=${per}ns, req_mrg=[format %.3f $req_mrg]ns, max_log=[format %.3f $max_log]ns, scan<[format %.3f $scan_thr]ns) ---"
  set paths [get_timing_paths -quiet -max_paths 2000 -setup -from $c -to $c -slack_lesser_than $scan_thr]
  puts "  Scanned endpoints: [llength $paths]"

  array unset fam_cnt;  array set fam_cnt  {}
  array unset fam_wns;  array set fam_wns  {}
  array unset fam_log;  array set fam_log  {}
  array unset fam_net;  array set fam_net  {}
  array unset fam_lvl;  array set fam_lvl  {}
  array unset fam_path; array set fam_path {}

  foreach p $paths {
    set slk [get_property SLACK $p]
    set sp  [get_property STARTPOINT_PIN $p]
    set ep  [get_property ENDPOINT_PIN $p]
    set key "[_xray_norm $sp] ==> [_xray_norm $ep]"

    if {![info exists fam_cnt($key)]} {
      set fam_cnt($key) 0
      set fam_wns($key) 999.0
    }
    incr fam_cnt($key)
    if {$slk < $fam_wns($key)} {
      set fam_wns($key)  $slk
      set fam_log($key)  [get_property DATAPATH_LOGIC_DELAY $p]
      set fam_net($key)  [get_property DATAPATH_NET_DELAY $p]
      set fam_lvl($key)  [get_property LOGIC_LEVELS $p]
      set fam_path($key) $p
    }
  }

  # Inspect cell structure once per unique normalized family (fast even for 2000 paths)
  array unset fam_tag; array set fam_tag {}
  array unset fam_cc;  array set fam_cc  {}
  foreach k [array names fam_wns] {
    set p $fam_path($k)
    set slk $fam_wns($k)
    set ld  $fam_log($k)
    set lvl $fam_lvl($k)

    set has_combo_dsp 0
    set has_macro     0
    set has_muxf      0
    set carry_chains  0
    set in_carry      0

    set pcells [get_cells -quiet -of_objects $p]
    foreach pc $pcells {
      set rn [get_property -quiet REF_NAME $pc]
      if {[string match "*CARRY*" $rn]} {
        if {!$in_carry} {
          incr carry_chains
          set in_carry 1
        }
      } else {
        set in_carry 0
      }
      if {[string match "MUXF*" $rn]} {
        set has_muxf 1
      }
      if {[string match "DSP48*" $rn]} {
        set has_macro 1
        set mreg [get_property -quiet MREG $pc]
        set preg [get_property -quiet PREG $pc]
        if {$mreg eq "0" || $preg eq "0"} {
          set has_combo_dsp 1
          set pcn [get_property NAME $pc]
          if {![info exists dsp_unreg_seen($pcn)]} {
            set dsp_unreg_seen($pcn) "MREG=$mreg PREG=$preg (clk=$cname slk=$slk)"
            incr dsp_unreg_cnt
          }
        }
      } elseif {[string match "RAMB*" $rn] || [string match "URAM288*" $rn]} {
        set has_macro 1
        set dob [get_property -quiet DOB_REG $pc]
        set doa [get_property -quiet DOA_REG $pc]
        if {$dob eq "0" || $doa eq "0"} {
          set pcn [get_property NAME $pc]
          if {![info exists ram_nooreg_seen($pcn)]} {
            set ram_nooreg_seen($pcn) "DOA_REG=$doa DOB_REG=$dob (clk=$cname slk=$slk)"
            incr ram_nooreg_cnt
          }
        }
      }
    }

    set tag "MARGIN"
    if {$has_combo_dsp} {
      set tag "COMBO_DSP"
    } elseif {$carry_chains >= 2} {
      set tag "CASC_CARRY"
    } elseif {$ld > $max_log || $lvl >= 12} {
      set tag "LOGIC_DEEP"
    } elseif {$has_muxf} {
      set tag "WIDE_MUXF"
    } elseif {$has_macro} {
      set tag "HARD_MACRO"
    }
    set fam_tag($k) $tag
    set fam_cc($k)  $carry_chains
  }

  set items [list]
  foreach k [array names fam_wns] { lappend items [list $fam_wns($k) $k] }
  set shown 0
  foreach it [lsort -real -index 0 $items] {
    incr shown
    if {$shown > 25} { break }
    lassign $it wns k
    puts [format {  #%02d [%-10s] slk=%6.3fns cnt=%3d lvl=%2d cc=%d log=%5.3f(%.0f%%) net=%5.3f | %s} \
          $shown $fam_tag($k) $wns $fam_cnt($k) $fam_lvl($k) $fam_cc($k) $fam_log($k) \
          [expr {100.0 * $fam_log($k) / $per}] $fam_net($k) $k]
  }

  # Also surface any CASC_CARRY or WIDE_MUXF families beyond top 25
  set extra 0
  foreach it [lrange [lsort -real -index 0 $items] 25 end] {
    lassign $it wns k
    if {$fam_tag($k) eq "CASC_CARRY" || $fam_tag($k) eq "WIDE_MUXF" || $fam_tag($k) eq "COMBO_DSP"} {
      incr extra
      if {$extra == 1} { puts "  --- Additional CASC_CARRY / WIDE_MUXF / COMBO_DSP families beyond Top 25 ---" }
      if {$extra <= 15} {
        puts [format {  +%02d [%-10s] slk=%6.3fns cnt=%3d lvl=%2d cc=%d log=%5.3f(%.0f%%) net=%5.3f | %s} \
              $extra $fam_tag($k) $wns $fam_cnt($k) $fam_lvl($k) $fam_cc($k) $fam_log($k) \
              [expr {100.0 * $fam_log($k) / $per}] $fam_net($k) $k]
      }
    }
  }
}

puts "\n=== 3. HARD-MACRO REGISTER AUDIT ON SCANNED PATHS ==="
puts "  Unpipelined DSP48 (MREG=0 or PREG=0): $dsp_unreg_cnt"
set s 0
foreach k [lsort [array names dsp_unreg_seen]] {
  incr s; if {$s > 10} { break }
  puts "    DSP: $k -> $dsp_unreg_seen($k)"
}
puts "  RAM without OREG (DOA_REG=0 or DOB_REG=0): $ram_nooreg_cnt"
set s 0
foreach k [lsort [array names ram_nooreg_seen]] {
  incr s; if {$s > 10} { break }
  puts "    RAM: $k -> $ram_nooreg_seen($k)"
}

puts "\n=== 4. WIDE DYNAMIC BARREL-SHIFTER / CROSSBAR MUXF7/F8 CLUSTER AUDIT (>= 64 MUXF) ==="
set muxf_cells [get_cells -quiet -hier -filter {REF_NAME =~ MUXF*}]
puts "  Total MUXF7/F8/F9 cells in design: [llength $muxf_cells]"
array set muxf_cnt {}
array set muxf_by_hier {}
foreach mc $muxf_cells {
  set p [_xray_parent [get_property NAME $mc] 1]
  incr muxf_cnt($p)
  lappend muxf_by_hier($p) $mc
}
set mlist [list]
foreach k [array names muxf_cnt] {
  if {$muxf_cnt($k) >= 64} { lappend mlist [list $muxf_cnt($k) $k] }
}
set mlist [lsort -integer -decreasing -index 0 $mlist]
puts [format "  %-8s %-10s %-10s %s" "MUXF_Cnt" "WorstSlk" "MaxSelFO" "Hierarchy (inspect barrel-shifter / wide-mux select replication)"]
puts "  ----------------------------------------------------------------------------------------------------"
set shown 0
foreach it $mlist {
  incr shown
  if {$shown > 15} { break }
  lassign $it cnt hier
  set sample_cells [lrange $muxf_by_hier($hier) 0 63]
  set wslk "N/A"
  set max_sfo 0
  if {[llength $sample_cells] > 0} {
    set tp [get_timing_paths -quiet -max_paths 1 -setup -through $sample_cells]
    if {[llength $tp] > 0} { set wslk [format "%.3fns" [get_property SLACK $tp]] }
    set spins [get_pins -quiet -of_objects $sample_cells -filter {REF_PIN_NAME == S}]
    set snets [get_nets -quiet -of_objects $spins]
    foreach sn $snets {
      set fo [get_property -quiet FLAT_PIN_COUNT $sn]
      if {$fo ne "" && $fo > $max_sfo} { set max_sfo $fo }
    }
  }
  puts [format "  %-8d %-10s %-10d %s" $cnt $wslk $max_sfo $hier]
}

puts "\n=== 5. HIGH-FANOUT PHYSICAL SIGNAL NET AUDIT (TOP 40 UNIQUE DRIVERS, FO >= 128) ==="
# Use -top_net_of_hierarchical_group to deduplicate hierarchical net segments to 1 entry per physical net!
set hf_nets [get_nets -quiet -hier -top_net_of_hierarchical_group -filter {FLAT_PIN_COUNT >= 128 && TYPE == SIGNAL}]
set nlist [list]
foreach n $hf_nets {
  set fo [get_property -quiet FLAT_PIN_COUNT $n]
  if {$fo ne ""} { lappend nlist [list $fo $n] }
}
set nlist [lsort -integer -decreasing -index 0 $nlist]
puts "  Total unique physical SIGNAL nets with FLAT_PIN_COUNT >= 128: [llength $nlist]"
puts [format "  %-6s %-14s %-8s %-6s %-6s %-6s %-6s %-9s %s" \
      "FO" "Class" "LUT+MUX" "RAM" "DSP" "FD_CE" "FD_SR" "WorstSlk" "Driver / Top Physical Net"]
puts "  ----------------------------------------------------------------------------------------------------"
set shown 0
set slk_queries 0
array set seen_drv {}
foreach it $nlist {
  if {$shown >= 40} { break }
  lassign $it fo n
  set drv [get_pins -quiet -leaf -of_objects $n -filter {DIRECTION == OUT}]
  set drv_key [expr {[llength $drv] > 0 ? [get_property NAME [lindex $drv 0]] : [get_property NAME $n]}]
  if {[info exists seen_drv($drv_key)]} { continue }
  set seen_drv($drv_key) 1
  incr shown

  set lpins [get_pins -quiet -leaf -of_objects $n -filter {DIRECTION == IN}]
  set c_lut 0; set c_ram 0; set c_dsp 0; set c_ce 0; set c_sr 0; set c_d 0
  foreach lp $lpins {
    set rpn [get_property -quiet REF_PIN_NAME $lp]
    set lc  [get_cells -quiet -of_objects $lp]
    set rn  [get_property -quiet REF_NAME $lc]
    if {[string match "LUT*" $rn] || [string match "MUXF*" $rn]} {
      incr c_lut
    } elseif {[string match "URAM288*" $rn] || [string match "RAMB*" $rn]} {
      incr c_ram
    } elseif {[string match "DSP48*" $rn]} {
      incr c_dsp
    } elseif {[string match "FD*" $rn]} {
      if {$rpn eq "CE"} {
        incr c_ce
      } elseif {$rpn eq "R" || $rpn eq "S" || $rpn eq "CLR" || $rpn eq "PRE"} {
        incr c_sr
      } else {
        incr c_d
      }
    }
  }
  set cls "OTHER"
  if {$c_ram >= 8 && $c_ce < [expr {$c_ram * 10}]} {
    set cls "WIDE_RAM_CTRL"
  } elseif {$c_dsp >= 8 && $c_ce < [expr {$c_dsp * 10}]} {
    set cls "WIDE_DSP_CTRL"
  } elseif {$c_lut >= 64} {
    set cls "WIDE_MUX_SEL"
  } elseif {$c_sr >= 64} {
    set cls "WIDE_SYNC_RST"
  } elseif {$c_ce >= 64} {
    set cls "WIDE_CE"
  } elseif {$c_d >= 64} {
    set cls "WIDE_DATA_FAN"
  }
  set wslk "-"
  if {$slk_queries < 15 && ($cls eq "WIDE_RAM_CTRL" || $cls eq "WIDE_DSP_CTRL" || $cls eq "WIDE_MUX_SEL")} {
    incr slk_queries
    set tp [get_timing_paths -quiet -max_paths 1 -setup -through $n]
    if {[llength $tp] > 0} { set wslk [format "%.3fns" [get_property SLACK $tp]] }
  }
  puts [format "  %-6d %-14s %-8d %-6d %-6d %-6d %-6d %-9s %s" \
        $fo $cls $c_lut $c_ram $c_dsp $c_ce $c_sr $wslk $drv_key]
}

puts "\n=== 6. WIDE-BUS CROSS-COLUMN MEMORY CLUSTER AUDIT (URAM288 >= 4, RAMB36E2 >= 8) ==="
proc _audit_mem_clusters {ref_pat min_cnt label parent_depth} {
  array set grp_cells {}
  foreach m [get_cells -quiet -hier -filter "REF_NAME =~ ${ref_pat}"] {
    set p [_xray_parent [get_property NAME $m] $parent_depth]
    lappend grp_cells($p) $m
  }
  puts "  $label (clusters with >= $min_cnt macros):"
  puts [format "    %-6s %-8s %-8s %-7s %-8s %-11s %-9s %-10s %-10s %s" \
        "Macros" "DIN_Pins" "DIN_Nets" "BcastFO" "DIN_LUT%" "MaxDinSelFO" "MaxCtrlFO" "WrWorstSlk" "RdWorstSlk" "Cluster Hierarchy"]
  puts "    ----------------------------------------------------------------------------------------------------------------------------"
  set clist [list]
  foreach k [array names grp_cells] {
    set cnt [llength $grp_cells($k)]
    if {$cnt >= $min_cnt} { lappend clist [list $cnt $k] }
  }
  foreach it [lsort -integer -decreasing -index 0 $clist] {
    lassign $it cnt k
    set cells $grp_cells($k)
    # Count active (non-const) DIN pins & unique driving nets -> BcastFO = DIN_Pins / DIN_Nets
    set din_pins_all [get_pins -quiet -of_objects $cells -filter {DIRECTION == IN && (REF_PIN_NAME =~ DIN_A* || REF_PIN_NAME =~ DIN_B* || REF_PIN_NAME =~ DINADIN* || REF_PIN_NAME =~ DINBDIN*)}]
    set din_nets [get_nets -quiet -top_net_of_hierarchical_group -of_objects $din_pins_all -filter {TYPE == SIGNAL}]
    set active_din_nets [llength $din_nets]
    set active_din_pins 0
    if {$active_din_nets > 0} {
      # Count how many DIN pins in this cluster are driven by SIGNAL nets
      set sig_din_pins [get_pins -quiet -leaf -of_objects $din_nets -filter {DIRECTION == IN && (REF_PIN_NAME =~ DIN_A* || REF_PIN_NAME =~ DIN_B* || REF_PIN_NAME =~ DINADIN* || REF_PIN_NAME =~ DINBDIN*)}]
      set active_din_pins [llength $sig_din_pins]
    }
    set bcast_fo [expr {($active_din_nets > 0) ? (1.0 * $active_din_pins / $active_din_nets) : 0.0}]
    set lut_din 0
    set max_din_sfo 0
    set max_din_sdrv "-"
    if {$active_din_nets > 0} {
      set drv_pins [get_pins -quiet -leaf -of_objects $din_nets -filter {DIRECTION == OUT}]
      set drv_cells [get_cells -quiet -of_objects $drv_pins]
      set lut_drv [filter -quiet $drv_cells {REF_NAME =~ LUT* || REF_NAME =~ MUXF*}]
      set lut_din [llength $lut_drv]
      if {$lut_din > 0} {
        set lin_pins [get_pins -quiet -of_objects $lut_drv -filter {DIRECTION == IN}]
        set lin_nets [get_nets -quiet -top_net_of_hierarchical_group -of_objects $lin_pins -filter {TYPE == SIGNAL}]
        foreach lin $lin_nets {
          set fo [get_property -quiet FLAT_PIN_COUNT $lin]
          if {$fo ne "" && $fo > $max_din_sfo} {
            set max_din_sfo $fo
            set dp [get_pins -quiet -leaf -of_objects $lin -filter {DIRECTION == OUT}]
            set max_din_sdrv [expr {[llength $dp] > 0 ? [_xray_norm [get_property NAME [lindex $dp 0]]] : [_xray_norm [get_property NAME $lin]]}]
          }
        }
      }
    }
    set lut_pct [expr {($active_din_nets > 0) ? (100.0 * $lut_din / $active_din_nets) : 0.0}]

    # Check max fanout on ADDR / WE / EN pins (cross-column control fanout risk)
    set ctrl_pins [get_pins -quiet -of_objects $cells -filter {DIRECTION == IN && (REF_PIN_NAME =~ ADDR* || REF_PIN_NAME =~ *WE* || REF_PIN_NAME =~ *EN*)}]
    set ctrl_nets [get_nets -quiet -top_net_of_hierarchical_group -of_objects $ctrl_pins -filter {TYPE == SIGNAL}]
    set max_cfo 0
    set max_cdrv "-"
    foreach cn $ctrl_nets {
      set fo [get_property -quiet FLAT_PIN_COUNT $cn]
      if {$fo ne "" && $fo > $max_cfo} {
        set max_cfo $fo
        set dp [get_pins -quiet -leaf -of_objects $cn -filter {DIRECTION == OUT}]
        set max_cdrv [expr {[llength $dp] > 0 ? [_xray_norm [get_property NAME [lindex $dp 0]]] : [_xray_norm [get_property NAME $cn]]}]
      }
    }

    # Worst setup slack into macro inputs and out of macro outputs
    set wr_slk "N/A"
    set tp_wr [get_timing_paths -quiet -max_paths 1 -setup -to $cells]
    if {[llength $tp_wr] > 0} { set wr_slk [format "%.3fns" [get_property SLACK $tp_wr]] }
    set rd_slk "N/A"
    set tp_rd [get_timing_paths -quiet -max_paths 1 -setup -from $cells]
    if {[llength $tp_rd] > 0} { set rd_slk [format "%.3fns" [get_property SLACK $tp_rd]] }

    puts [format {    %-6d %-8d %-8d %5.2fx  %6.1f%%  %-11d %-9d %-10s %-10s %s} \
          $cnt $active_din_pins $active_din_nets $bcast_fo $lut_pct $max_din_sfo $max_cfo $wr_slk $rd_slk $k]
    if {$max_din_sfo >= 128 || $max_cfo >= 128 || $bcast_fo >= 2.0} {
      puts "           -> DinSelDrv($max_din_sfo): $max_din_sdrv | CtrlDrv($max_cfo): $max_cdrv"
    }
  }
}

_audit_mem_clusters "URAM288*"  4 "URAM288 Clusters"  3
_audit_mem_clusters "RAMB36E2*" 8 "RAMB36E2 Clusters" 2

puts "\n=== 6B. WIDE REGISTER BANK AUDIT (>= 256 BITS WITH BitFO >= 4 OR RAM_FANOUT >= 2) ==="
set all_ffs [get_cells -quiet -hier -filter {IS_PRIMITIVE && REF_NAME =~ FD*}]
array set ff_w {}
array set ff_sample {}
foreach f $all_ffs {
  set nb [_xray_norm [get_property NAME $f]]
  incr ff_w($nb)
  if {![info exists ff_sample($nb)]} { set ff_sample($nb) $f }
}
set wlist [list]
foreach k [array names ff_w] {
  if {$ff_w($k) >= 256} { lappend wlist [list $ff_w($k) $k] }
}
set wlist [lsort -integer -decreasing -index 0 $wlist]
puts "  Total wide FF banks (>= 256 bits): [llength $wlist] (showing BitFO >= 4 or RAM_loads >= 2, top 35)"
puts [format "  %-6s %-7s %-12s %s" "Bits" "BitFO" "Dst(L/R/D/F)" "Normalized Wide FF Bus"]
puts "  ----------------------------------------------------------------------------------------------------"
set wshown 0
foreach it $wlist {
  if {$wshown >= 35} { break }
  lassign $it bits k
  set sf $ff_sample($k)
  set qpin [get_pins -quiet -of_objects $sf -filter {REF_PIN_NAME == Q}]
  set qnet [get_nets -quiet -top_net_of_hierarchical_group -of_objects $qpin]
  if {[llength $qnet] == 0} { continue }
  set bfo [get_property -quiet FLAT_PIN_COUNT [lindex $qnet 0]]
  set lpins [get_pins -quiet -leaf -of_objects [lindex $qnet 0] -filter {DIRECTION == IN}]
  set n_l 0; set n_r 0; set n_d 0; set n_f 0
  foreach lp $lpins {
    set rn [get_property -quiet REF_NAME [get_cells -quiet -of_objects $lp]]
    if {[string match "LUT*" $rn] || [string match "MUXF*" $rn]} { incr n_l } \
    elseif {[string match "URAM*" $rn] || [string match "RAMB*" $rn]} { incr n_r } \
    elseif {[string match "DSP*" $rn]} { incr n_d } \
    elseif {[string match "FD*" $rn]} { incr n_f }
  }
  if {$bfo >= 4 || $n_r >= 2} {
    incr wshown
    puts [format "  %-6d %-7d L%d/R%d/D%d/F%-3d %s" $bits $bfo $n_l $n_r $n_d $n_f $k]
  }
}

puts "\n=== 7. CONTROL SET SUMMARY ==="
puts [report_control_sets -return_string]

puts "\n=============================================================================="
if {$gate_fail && $strict_gate} {
  puts "POST_SYNTH_TIMING_XRAY: STRICT GATE FAILED (fix logic/macro/wide-bus paths before place_design)"
  exit 1
} elseif {$gate_fail || $warn_cnt > 0} {
  puts "POST_SYNTH_TIMING_XRAY: WARNINGS DETECTED (gate_fail=$gate_fail, low_margin_clks=$warn_cnt -> review Sections 2, 4, 5, 6 before place_design)"
} else {
  puts "POST_SYNTH_TIMING_XRAY: ALL CLOCK DOMAINS WITHIN POST-SYNTH BUDGET (verify Sections 4, 5, 6 wide-bus risks!)"
}
puts "=============================================================================="
if {$dcp_path ne ""} { exit 0 }
