# ==============================================================================
# post_impl_timing_xray.tcl — Post-Place / Post-Route Five-Bucket Timing X-Ray
# ==============================================================================
# Usage:
#   vivado -mode batch -nojournal -nolog -source post_impl_timing_xray.tcl \
#     -tclargs <placed_or_routed.dcp> [max_families]
#
# Classifies all failing setup families into 5 actionable, project-agnostic buckets:
#   [LOGIC]           : Logic% > 45%, Levels >= 12, >= 2 cascaded CARRY8 chains,
#                       or unpipelined DSP48
#   [HARD_MACRO]      : BRAM/URAM/DSP clk-to-out startpoint
#   [WIDE_BUS]        : Wide-bus cross-column broadcast into RAM/URAM/DSP DIN/ADDR
#                       OR wide dynamic barrel-shifter / MUXF7/F8 cone
#                       OR >= 64-bit route-heavy failing bus family
#   [SKEW_OR_FANOUT]  : Clock Skew < -0.15 ns or single-net fanout >= 128
#   [ROUTE_CONGEST]   : Generic routing congestion (Logic% <= 30%, Route% >= 70%)
# Also separates true system reset tree paths from functional sync-clear paths.
# ==============================================================================

set dcp_path     [string trim [lindex $argv 0]]
set max_families 25
if {[llength $argv] >= 2 && [lindex $argv 1] ne ""} {
  set max_families [expr {int([lindex $argv 1])}]
}
if {$dcp_path eq ""} {
  error "Usage: post_impl_timing_xray.tcl <placed_or_routed.dcp> [max_families]"
}

set_param general.maxThreads 4
open_checkpoint $dcp_path

proc _impl_norm {pin} {
  regsub -all {\[[0-9]+\]} $pin "[*]" s
  regsub -all {_rep[0-9_]*} $s "" s
  regsub -all {_replica[0-9_]*} $s "" s
  regsub -all {__[0-9]+} $s "" s
  return $s
}

puts "=== 1. TIMING SUMMARY ==="
puts [report_timing_summary -no_detailed_paths -return_string]

set fpaths [get_timing_paths -quiet -max_paths 3000 -slack_lesser_than 0.0 -setup]
puts "\n=== 2. FIVE-BUCKET CLASSIFICATION (FAILING ENDPOINTS: [llength $fpaths]) ==="

array set fam_cnt  {}
array set fam_wns  {}
array set fam_lvl  {}
array set fam_log  {}
array set fam_net  {}
array set fam_dd   {}
array set fam_skew {}
array set fam_sp   {}
array set fam_ep   {}
array set fam_path {}

set sys_rst_fail  0
set func_rst_fail 0

foreach p $fpaths {
  set slk  [get_property SLACK $p]
  set sp   [get_property STARTPOINT_PIN $p]
  set ep   [get_property ENDPOINT_PIN $p]

  if {[string match "*rst*" [string tolower $sp]] || [string match "*reset*" [string tolower $sp]]} {
    incr sys_rst_fail
  } elseif {[regexp {/(R|S|CLR|PRE|SR|RST|RSTB|RSTA|RSTREG.*)$} $ep]} {
    incr func_rst_fail
  }

  set key "[_impl_norm $sp] ==> [_impl_norm $ep]"
  if {![info exists fam_cnt($key)]} {
    set fam_cnt($key) 0
    set fam_wns($key) 999.0
  }
  incr fam_cnt($key)
  if {$slk < $fam_wns($key)} {
    set fam_wns($key)  $slk
    set fam_lvl($key)  [get_property LOGIC_LEVELS $p]
    set fam_dd($key)   [get_property DATAPATH_DELAY $p]
    set fam_log($key)  [get_property DATAPATH_LOGIC_DELAY $p]
    set fam_net($key)  [get_property DATAPATH_NET_DELAY $p]
    set sk [get_property -quiet SKEW $p]
    if {$sk eq ""} { set sk 0.0 }
    set fam_skew($key) $sk
    set fam_sp($key)   $sp
    set fam_ep($key)   $ep
    set fam_path($key) $p
  }
}

array set fam_bkt  {}
array set fam_fo   {}
array set bkt_cnt  {LOGIC 0 HARD_MACRO 0 WIDE_BUS 0 SKEW_OR_FANOUT 0 ROUTE_CONGEST 0}

foreach k [array names fam_wns] {
  set p    $fam_path($k)
  set lvl  $fam_lvl($k)
  set dd   $fam_dd($k)
  set ld   $fam_log($k)
  set nd   $fam_net($k)
  set skew $fam_skew($k)
  set sp   $fam_sp($k)
  set ep   $fam_ep($k)
  set cnt  $fam_cnt($k)
  set lpct [expr {($dd > 0.001) ? (100.0 * $ld / $dd) : 0.0}]

  set has_combo_dsp 0
  set has_muxf      0
  set carry_chains  0
  set in_carry      0
  foreach pc [get_cells -quiet -of_objects $p] {
    set rn [get_property -quiet REF_NAME $pc]
    if {[string match "*CARRY*" $rn]} {
      if {!$in_carry} { incr carry_chains; set in_carry 1 }
    } else {
      set in_carry 0
    }
    if {[string match "MUXF*" $rn]} { set has_muxf 1 }
    if {[string match "DSP48*" $rn]} {
      set mreg [get_property -quiet MREG $pc]
      set preg [get_property -quiet PREG $pc]
      if {$mreg eq "0" || $preg eq "0"} { set has_combo_dsp 1 }
    }
  }

  set max_fo 0
  foreach pn [get_nets -quiet -of_objects $p -filter {TYPE == SIGNAL}] {
    set fo [get_property -quiet FLAT_PIN_COUNT $pn]
    if {$fo ne "" && $fo > $max_fo} { set max_fo $fo }
  }
  set fam_fo($k) $max_fo

  set sp_cell [get_cells -quiet -of_objects [get_pins -quiet $sp]]
  set ep_cell [get_cells -quiet -of_objects [get_pins -quiet $ep]]
  set sp_rn   [get_property -quiet REF_NAME $sp_cell]
  set ep_rn   [get_property -quiet REF_NAME $ep_cell]

  set is_macro_src [expr {[string match "URAM288*" $sp_rn] || [string match "RAMB*" $sp_rn] || [string match "DSP48*" $sp_rn]}]
  set is_macro_dst [expr {[string match "URAM288*" $ep_rn] || [string match "RAMB*" $ep_rn] || [string match "DSP48*" $ep_rn]}]

  if {$lpct > 45.0 || $lvl >= 12 || $carry_chains >= 2 || $has_combo_dsp} {
    set bkt "LOGIC"
  } elseif {$is_macro_src} {
    set bkt "HARD_MACRO"
  } elseif {($is_macro_dst && ($cnt >= 8 || $nd > 2.5)) || ($has_muxf && ($cnt >= 8 || $max_fo >= 64)) || ($cnt >= 64 && $nd > 2.5)} {
    set bkt "WIDE_BUS"
  } elseif {$skew < -0.15 || $max_fo >= 128} {
    set bkt "SKEW_OR_FANOUT"
  } else {
    set bkt "ROUTE_CONGEST"
  }

  set fam_bkt($k) $bkt
  incr bkt_cnt($bkt) $cnt
}

puts "  System Reset-Source Failing Endpoints : $sys_rst_fail"
puts "  Functional Sync-Clear (*/R) Endpoints : $func_rst_fail"
foreach b {LOGIC HARD_MACRO WIDE_BUS SKEW_OR_FANOUT ROUTE_CONGEST} {
  puts [format "  Bucket %-16s : %4d endpoints" $b $bkt_cnt($b)]
}

puts "\n=== 3. TOP $max_families FAILING FAMILIES ==="
set items [list]
foreach k [array names fam_wns] { lappend items [list $fam_wns($k) $k] }
set idx 0
foreach it [lsort -real -index 0 $items] {
  incr idx
  if {$idx > $max_families} { break }
  lassign $it wns k
  puts [format {  F%02d [%-14s] slk=%6.3fns cnt=%3d lvl=%2d log=%5.3f net=%5.3f fo=%4d skew=%6.3f | %s} \
        $idx $fam_bkt($k) $wns $fam_cnt($k) $fam_lvl($k) $fam_log($k) $fam_net($k) $fam_fo($k) $fam_skew($k) $k]
}

puts "\n=== 4. CONGESTION ANALYSIS ==="
if {[catch {puts [report_design_analysis -congestion -return_string]} cerr]} {
  puts "  (congestion report unavailable: $cerr)"
}

puts "\n=== 5. VIVADO QoR SUGGESTIONS (TOP 5) ==="
if {[catch {puts [report_qor_suggestions -max_strategies 5 -return_string]} rerr]} {
  puts "  (RQS unavailable: $rerr)"
}
exit 0
