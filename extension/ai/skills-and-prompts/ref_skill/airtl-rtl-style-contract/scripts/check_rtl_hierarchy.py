#!/usr/bin/env python3
"""Check Airtl RTL hierarchy rules: structural containers are pure wiring (0 always)."""

from __future__ import annotations

import argparse
import fnmatch
import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Iterable


RTL_SUFFIXES = {".v", ".sv"}
MODULE_RE = re.compile(
    r"\bmodule\s+(?:(?:automatic|static)\s+)?([A-Za-z_$][\w$]*)\b(.*?)\bendmodule\b",
    re.S | re.I,
)
SUBROUTINE_BLOCK_RE = re.compile(
    r"\b(function|task|property|sequence)\b.*?\bend\1\b",
    re.S | re.I,
)
BLOCK_LABEL_RE = re.compile(
    r"\b(begin|end|endgenerate|endmodule|endcase|fork|join|join_any|join_none)"
    r"\s*:\s*[A-Za-z_$][\w$]*",
    re.I,
)
INSTANCE_HEAD_RE = re.compile(
    r"(?:^|[;{}()\n]|\b(?:begin|generate|else)\b)\s*"
    r"(?:[A-Za-z_$][\w$]*\s*:\s*)?"
    r"([A-Za-z_$][\w$]*)\s+"
    r"([A-Za-z_$][\w$]*)\s*"
    r"(?:\[[^\]]*\]\s*)*\("
)
ALWAYS_RE = re.compile(r"\b(always(?:_comb|_ff|_latch)?)\b", re.I)
FUNCTIONAL_TOKEN_RE = re.compile(
    r"\b(always(?:_comb|_ff|_latch)?|initial|final|casex|casez|"
    r"foreach|forever|repeat|while|function|task)\b",
    re.I,
)
ASSIGN_RE = re.compile(r"\bassign\b(.*?);", re.S | re.I)
MARKER_STRUCTURE_RE = re.compile(
    r"RTL_STRUCTURE\s*:\s*(behavioral|wiring)\b", re.I
)
MARKER_COUNT_RE = re.compile(
    r"RTL_CHILD_INSTANCE_SITES\s*:\s*(\d+)\b", re.I
)
BASED_CONST_RE = re.compile(r"^\d*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ]+$")
UNBASED_CONST_RE = re.compile(r"^'[01xXzZ]$")
INT_CONST_RE = re.compile(r"^\d[0-9_]*$")
SCOPED_IDENT_RE = re.compile(
    r"^(?:([A-Za-z_$][\w$]*)\s*::\s*)?([A-Za-z_$][\w$]*)"
)
SLICE_FORBIDDEN_RE = re.compile(r"[&|^~!?=<>]")

KEYWORDS = {
    "always", "always_comb", "always_ff", "always_latch", "assign", "assert",
    "assume", "automatic", "begin", "bit", "byte", "case", "casex", "casez",
    "const", "cover", "default", "do", "else", "end", "endcase", "endfunction",
    "endgenerate", "endmodule", "endproperty", "endsequence", "endtask",
    "export", "final", "for", "foreach", "forever", "fork", "function",
    "generate", "genvar", "if", "iff", "import", "initial", "inout", "input",
    "int", "integer", "join", "join_any", "join_none", "localparam", "logic",
    "longint", "module", "negedge", "output", "package", "parameter",
    "posedge", "property", "real", "realtime", "ref", "reg", "repeat",
    "return", "sequence", "shortint", "signed", "static", "string", "struct",
    "supply0", "supply1", "task", "time", "tri", "typedef", "union",
    "unique", "unique0", "unsigned", "var", "void", "wait", "while", "wire",
}

PRIMITIVES = {
    "and", "or", "xor", "xnor", "nand", "nor", "not", "buf", "bufif0",
    "bufif1", "notif0", "notif1", "pullup", "pulldown", "tran", "tranif0",
    "tranif1",
}
EXACT_PRIMITIVES_LOWER = {
    # AMD / Xilinx exact device primitives (synced with amd_vivado_profile.cpp)
    "fdce", "fdpe", "fdre", "fdse", "ldce", "ldpe",
    "gnd", "vcc", "xadc", "ps7", "ps8", "ps9", "keeper", "pullup", "pulldown",
    # Intel / Altera exact device primitives (synced with intel_quartus_profile.cpp)
    "dcfifo", "scfifo", "iopll", "fpll",
}
UPPER_PRIMITIVE_PREFIXES = (
    # AMD / Xilinx uppercase shorthand prefixes (avoid matching lowercase business modules)
    "MMCM", "PLL", "LUT", "FD", "SRL", "CARRY", "DSP", "RAMB", "URAM", "GT",
    "ALT", "LPM_", "TWENTYNM_", "FOURTEENNM_", "DCFIFO", "SCFIFO",
)
LOWER_PRIMITIVE_PREFIXES = (
    # AMD / Xilinx device & sync primitives (synced with amd_vivado_profile.cpp)
    "xpm_cdc_", "xpm_fifo_", "xpm_memory_", "xpm_",
    "ibuf", "obuf", "iobuf", "bufg", "bufr", "bufio", "bufh", "bufmr", "bufce",
    "idelay", "odelay", "iserdes", "oserdes", "iddr", "oddr",
    "mmcme", "mmcm_base", "mmcm_adv", "plle", "pll_base", "pll_adv",
    "dsp48", "dsp58", "ramb18", "ramb36", "fifo18", "fifo36", "uram288",
    "ram32", "ram64", "ram128", "ram256",
    "srl16", "srlc16", "srlc32",
    "lut1", "lut2", "lut3", "lut4", "lut5", "lut6",
    "muxf7", "muxf8", "muxf9", "carry4", "carry8",
    "gthe", "gtye", "gtxe", "gtpe", "gtme",
    "startupe", "icape", "dna_port", "usr_access", "sysmone", "frame_ecc", "bscane",
    "pcie_2_", "pcie_3_", "pcie_4_", "pcie4", "pcie5", "cmace", "ilkne",
    # Intel / Altera device & sync primitives (synced with intel_quartus_profile.cpp)
    "altera_std_synchronizer", "altera_reset_controller", "altera_avalon_",
    "altsyncram", "altdpram", "altpll", "altddio_", "altlvds_", "altclkctrl",
    "altiobuf", "altgxb", "lpm_", "twentynm_", "tennm_", "fourteennm_",
    "stratixv_", "arriav_", "cyclonev_", "agilex_",
    "dcfifo", "scfifo", "iopll", "fpll",
    # ASIC / generic clock-gating & standard-cell primitives (synced with asic_generic_profile.cpp)
    "clk_gate", "icg_", "cklnqd", "ckbd", "clkgate",
    "std_sync", "sync_cell", "sync2", "sync3",
)
ASIC_SYNC_SUBSTRINGS = (
    "sync2", "sync3", "sync_cell", "std_sync", "sdfsync", "synchronizer",
)
GENERATED_PATH_PARTS = {
    ".gen", ".runs", ".hw", ".ip_user_files", "ip_user_files",
}
GENERATED_NAME_PATTERNS = (
    "*_sim_netlist.v", "*_stub.v", "*_wrapper.v",
)


def strip_comments(text: str) -> str:
    """Replace comments and string contents with spaces while preserving offsets."""
    out = list(text)
    state = "code"
    i = 0
    while i < len(out):
        ch = out[i]
        nxt = out[i + 1] if i + 1 < len(out) else ""
        if state == "code":
            if ch == "/" and nxt == "/":
                out[i] = out[i + 1] = " "
                state = "line"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                out[i] = out[i + 1] = " "
                state = "block"
                i += 2
                continue
            if ch == '"':
                state = "string"
        elif state == "line":
            if ch == "\n":
                state = "code"
            else:
                out[i] = " "
        elif state == "block":
            if ch == "*" and nxt == "/":
                out[i] = out[i + 1] = " "
                state = "code"
                i += 2
                continue
            if ch != "\n":
                out[i] = " "
        elif state == "string":
            if ch == "\\":
                out[i] = " "
                if i + 1 < len(out) and out[i + 1] != "\n":
                    out[i + 1] = " "
                i += 2
                continue
            if ch == '"':
                state = "code"
            elif ch != "\n":
                out[i] = " "
        i += 1
    return "".join(out)


def is_primitive(name: str) -> bool:
    if name in PRIMITIVES:
        return True
    if name.startswith(UPPER_PRIMITIVE_PREFIXES):
        return True
    lower = name.lower()
    if lower in EXACT_PRIMITIVES_LOWER:
        return True
    if lower.startswith(LOWER_PRIMITIVE_PREFIXES):
        return True
    return any(sub in lower for sub in ASIC_SYNC_SUBSTRINGS)


def is_generated_file(path: Path) -> bool:
    lowered = {part.lower() for part in path.parts}
    if lowered & GENERATED_PATH_PARTS:
        return True
    return any(path.match(pattern) for pattern in GENERATED_NAME_PATTERNS)


def is_excluded_file(
    path: Path,
    exclude_globs: Iterable[str],
    roots: Iterable[Path] = (),
) -> bool:
    patterns = tuple(exclude_globs)
    if not patterns:
        return False
    resolved_path = path.resolve()
    relatives: list[str] = []
    for root in roots:
        resolved_root = root.resolve()
        base = resolved_root.parent if resolved_root.is_file() else resolved_root
        try:
            relatives.append(resolved_path.relative_to(base).as_posix())
        except ValueError:
            continue
    if not relatives:
        relatives.append(resolved_path.as_posix())
    return any(
        fnmatch.fnmatch(rel, pattern)
        for rel in relatives
        for pattern in patterns
    )


def find_marker(text: str, module_start: int) -> tuple[str | None, int | None]:
    prefix = text[max(0, module_start - 800):module_start]
    structures = list(MARKER_STRUCTURE_RE.finditer(prefix))
    counts = list(MARKER_COUNT_RE.finditer(prefix))
    role = structures[-1].group(1).lower() if structures else None
    count = int(counts[-1].group(1)) if counts else None
    return role, count


def skip_balanced(
    text: str,
    open_pos: int,
    open_char: str = "(",
    close_char: str = ")",
) -> int:
    depth = 1
    pos = open_pos + 1
    length = len(text)
    while pos < length and depth > 0:
        if text[pos] == open_char:
            depth += 1
        elif text[pos] == close_char:
            depth -= 1
        pos += 1
    return pos - 1 if depth == 0 else -1


def extract_module_body_with_offset(raw_after_name: str) -> tuple[str, int]:
    pos = 0
    length = len(raw_after_name)
    while pos < length:
        while pos < length and raw_after_name[pos].isspace():
            pos += 1
        if re.match(r"import\b", raw_after_name[pos:], re.I):
            semi = raw_after_name.find(";", pos)
            if semi < 0:
                return "", length
            pos = semi + 1
            continue
        break

    while pos < length:
        ch = raw_after_name[pos]
        if ch == "(":
            close_idx = skip_balanced(raw_after_name, pos, "(", ")")
            if close_idx < 0:
                return "", length
            pos = close_idx + 1
            continue
        if ch == "[":
            close_idx = skip_balanced(raw_after_name, pos, "[", "]")
            if close_idx < 0:
                return "", length
            pos = close_idx + 1
            continue
        if ch == "{":
            close_idx = skip_balanced(raw_after_name, pos, "{", "}")
            if close_idx < 0:
                return "", length
            pos = close_idx + 1
            continue
        if ch == ";":
            return raw_after_name[pos + 1:], pos + 1
        pos += 1
    return "", length


def extract_module_body(raw_after_name: str) -> str:
    body, _ = extract_module_body_with_offset(raw_after_name)
    return body


def strip_hash_params(text: str) -> str:
    out: list[str] = []
    pos = 0
    length = len(text)
    while pos < length:
        if text[pos] == "#":
            look = pos + 1
            while look < length and text[look].isspace():
                look += 1
            if look < length and text[look] == "(":
                close_idx = skip_balanced(text, look, "(", ")")
                if close_idx >= 0:
                    out.append(" ")
                    pos = close_idx + 1
                    continue
        out.append(text[pos])
        pos += 1
    return "".join(out)


def find_instances(body: str) -> list[tuple[str, str]]:
    without_subroutines = SUBROUTINE_BLOCK_RE.sub(" ", body)
    without_labels = BLOCK_LABEL_RE.sub(lambda m: m.group(1), without_subroutines)
    stripped = strip_hash_params(without_labels)

    children: list[tuple[str, str]] = []
    pos = 0
    length = len(stripped)
    while pos < length:
        match = INSTANCE_HEAD_RE.search(stripped, pos)
        if match is None:
            break
        child_type, instance_name = match.group(1), match.group(2)
        if child_type.lower() in KEYWORDS:
            pos = match.start(1) + len(child_type)
            continue
        open_paren = match.end() - 1
        close_paren = skip_balanced(stripped, open_paren, "(", ")")
        pos = (close_paren + 1) if close_paren >= 0 else match.end()
        if is_primitive(child_type):
            continue
        children.append((child_type, instance_name))
    return children


def split_top_level_commas(text: str) -> list[str]:
    parts: list[str] = []
    paren = 0
    bracket = 0
    brace = 0
    start = 0
    for idx, ch in enumerate(text):
        if ch == "(":
            paren += 1
        elif ch == ")" and paren > 0:
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]" and bracket > 0:
            bracket -= 1
        elif ch == "{":
            brace += 1
        elif ch == "}" and brace > 0:
            brace -= 1
        elif ch == "," and paren == 0 and bracket == 0 and brace == 0:
            parts.append(text[start:idx].strip())
            start = idx + 1
    parts.append(text[start:].strip())
    return parts


def find_top_level_colon(text: str) -> int:
    paren = 0
    bracket = 0
    brace = 0
    for idx, ch in enumerate(text):
        if ch == "(":
            paren += 1
        elif ch == ")" and paren > 0:
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]" and bracket > 0:
            bracket -= 1
        elif ch == "{":
            brace += 1
        elif ch == "}" and brace > 0:
            brace -= 1
        elif ch == ":" and paren == 0 and bracket == 0 and brace == 0:
            prev_ch = text[idx - 1] if idx > 0 else ""
            next_ch = text[idx + 1] if idx + 1 < len(text) else ""
            if prev_ch != ":" and next_ch != ":":
                return idx
    return -1


def is_slice_or_count_expr(expr: str, *, allow_colon: bool) -> bool:
    text = expr.strip()
    if not text or SLICE_FORBIDDEN_RE.search(text):
        return False
    if not allow_colon and ":" in text:
        return False
    allowed_chars_re = (
        r"^[A-Za-z0-9_$'+\-*/%().,:\s]+$"
        if allow_colon
        else r"^[A-Za-z0-9_$'+\-*/%().\s]+$"
    )
    return re.fullmatch(allowed_chars_re, text) is not None


def is_wiring_expr(expr: str) -> bool:
    text = expr.strip()
    if not text:
        return False

    if text.startswith("(") and skip_balanced(text, 0, "(", ")") == len(text) - 1:
        return is_wiring_expr(text[1:-1])

    # SystemVerilog aggregate assignment pattern: '{field: expr, ...} or '{default: '0}
    if (
        text.startswith("'{")
        and skip_balanced(text, 1, "{", "}") == len(text) - 1
    ):
        inner = text[2:-1].strip()
        if not inner:
            return False
        items = split_top_level_commas(inner)
        if not items:
            return False
        for item in items:
            if not item:
                return False
            colon_idx = find_top_level_colon(item)
            if colon_idx >= 0:
                key = item[:colon_idx].strip()
                val = item[colon_idx + 1:].strip()
                if not re.fullmatch(r"[A-Za-z0-9_$]+", key):
                    return False
                if not is_wiring_expr(val):
                    return False
            else:
                if not is_wiring_expr(item):
                    return False
        return True

    if text.startswith("{") and skip_balanced(text, 0, "{", "}") == len(text) - 1:
        inner = text[1:-1].strip()
        if not inner:
            return False
        paren = 0
        bracket = 0
        brace = 0
        top_comma = False
        first_inner_brace = -1
        for idx, ch in enumerate(inner):
            if ch == "(":
                paren += 1
            elif ch == ")" and paren > 0:
                paren -= 1
            elif ch == "[":
                bracket += 1
            elif ch == "]" and bracket > 0:
                bracket -= 1
            elif ch == "{":
                if paren == 0 and bracket == 0 and brace == 0 and first_inner_brace < 0:
                    first_inner_brace = idx
                brace += 1
            elif ch == "}" and brace > 0:
                brace -= 1
            elif ch == "," and paren == 0 and bracket == 0 and brace == 0:
                top_comma = True
                break
        if (
            not top_comma
            and first_inner_brace > 0
            and skip_balanced(inner, first_inner_brace, "{", "}") == len(inner) - 1
        ):
            count_expr = inner[:first_inner_brace].strip()
            replicated = inner[first_inner_brace:].strip()
            return (
                is_slice_or_count_expr(count_expr, allow_colon=False)
                and is_wiring_expr(replicated)
            )
        items = split_top_level_commas(inner)
        return bool(items) and all(bool(item) and is_wiring_expr(item) for item in items)

    if (
        UNBASED_CONST_RE.fullmatch(text)
        or BASED_CONST_RE.fullmatch(text)
        or INT_CONST_RE.fullmatch(text)
    ):
        return True

    ident_match = SCOPED_IDENT_RE.match(text)
    if ident_match is None:
        return False
    base_ident = ident_match.group(2)
    if base_ident.lower() in KEYWORDS:
        return False
    rest = text[ident_match.end():].strip()
    while rest:
        if rest.startswith("."):
            member_match = re.match(r"^\.\s*([A-Za-z_$][\w$]*)", rest)
            if member_match is None:
                return False
            rest = rest[member_match.end():].strip()
            continue
        if rest.startswith("["):
            close_b = skip_balanced(rest, 0, "[", "]")
            if close_b < 0:
                return False
            if not is_slice_or_count_expr(rest[1:close_b], allow_colon=True):
                return False
            rest = rest[close_b + 1:].strip()
            continue
        return False
    return True


def _single_assign_item_is_wiring(assign_item: str, *, require_eq: bool) -> bool:
    paren = 0
    bracket = 0
    brace = 0
    eq_pos = -1
    for idx, ch in enumerate(assign_item):
        if ch == "(":
            paren += 1
        elif ch == ")" and paren > 0:
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]" and bracket > 0:
            bracket -= 1
        elif ch == "{":
            brace += 1
        elif ch == "}" and brace > 0:
            brace -= 1
        elif ch == "=" and paren == 0 and bracket == 0 and brace == 0:
            prev_ch = assign_item[idx - 1] if idx > 0 else ""
            next_ch = assign_item[idx + 1] if idx + 1 < len(assign_item) else ""
            if prev_ch not in ("!", "=", "<", ">") and next_ch != "=":
                eq_pos = idx
                break
    if eq_pos >= 0:
        lhs = assign_item[:eq_pos].strip()
        rhs = assign_item[eq_pos + 1:]
        if not lhs:
            return False
        return is_wiring_expr(rhs)
    if require_eq:
        return False
    return is_wiring_expr(assign_item)


def assign_rhs_is_wiring(assign_clause: str) -> bool:
    items = split_top_level_commas(assign_clause)
    if not items:
        return False
    require_eq = len(items) > 1
    return all(
        bool(item) and _single_assign_item_is_wiring(item, require_eq=require_eq)
        for item in items
    )


def line_number_at(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def inspect_module(
    path: Path,
    name: str,
    raw_after_name: str,
    full_text: str,
    module_start: int,
    raw_after_name_start: int,
):
    body, rel_body_offset = extract_module_body_with_offset(raw_after_name)
    body_abs_start = raw_after_name_start + rel_body_offset
    children = find_instances(body)

    declared_role, declared_count = find_marker(full_text, module_start)
    has_children = len(children) > 0
    effective_role = "wiring" if (has_children or declared_role == "wiring") else "behavioral"

    violations: list[str] = []

    # Optional legacy markers are not required; when present, validate consistency.
    if declared_role is not None and has_children and declared_role != "wiring":
        violations.append(
            "line %d: RTL_STRUCTURE=%s conflicts with %d business child instance(s); "
            "containers must be pure wiring"
            % (line_number_at(full_text, module_start), declared_role, len(children))
        )
    if declared_count is not None and declared_count != len(children):
        violations.append(
            "line %d: RTL_CHILD_INSTANCE_SITES=%d does not match detected count %d"
            % (line_number_at(full_text, module_start), declared_count, len(children))
        )

    if effective_role == "wiring":
        # 1. Zero always blocks allowed in any structural container (0 always rule).
        for always_match in ALWAYS_RE.finditer(body):
            line_no = line_number_at(full_text, body_abs_start + always_match.start())
            violations.append(
                "line %d: container module with %d business child instance(s) "
                "must not contain '%s' (0 always rule)"
                % (line_no, len(children), always_match.group(1).lower())
            )

        # 2. Zero other procedural / behavioral constructs allowed in containers.
        for tok_match in FUNCTIONAL_TOKEN_RE.finditer(body):
            tok = tok_match.group(1).lower()
            if tok.startswith("always"):
                continue
            line_no = line_number_at(full_text, body_abs_start + tok_match.start())
            violations.append(
                "line %d: wiring container contains functional logic '%s'"
                % (line_no, tok)
            )

        for for_match in re.finditer(r"\bfor\b", body, re.I):
            if re.search(r"\bgenvar\b", body, re.I) is None:
                line_no = line_number_at(full_text, body_abs_start + for_match.start())
                violations.append(
                    "line %d: wiring container contains procedural 'for' loop without genvar"
                    % line_no
                )
                break

        # 3. Pure-wiring assign whitelist (aliases, slices, concats, replications,
        #    constants, interface/struct members, aggregate wiring patterns only).
        for assignment in ASSIGN_RE.finditer(body):
            if not assign_rhs_is_wiring(assignment.group(1)):
                line_no = line_number_at(full_text, body_abs_start + assignment.start())
                violations.append(
                    "line %d: wiring assign is not pure wiring "
                    "(only alias/slice/concat/replication/constant/struct-or-interface member allowed)"
                    % line_no
                )

    return {
        "file": str(path),
        "module": name,
        "role": effective_role,
        "declared_role": declared_role,
        "declared_child_instances": declared_count,
        "detected_child_instances": len(children),
        "children": [
            {"type": child_type, "instance": instance_name}
            for child_type, instance_name in children
        ],
        "violations": violations,
    }


def scan_file(path: Path):
    original = path.read_text(encoding="utf-8", errors="replace")
    cleaned = strip_comments(original)
    modules = []
    for match in MODULE_RE.finditer(cleaned):
        name = match.group(1)
        raw_after_name = match.group(2)
        modules.append(
            inspect_module(
                path,
                name,
                raw_after_name,
                original,
                match.start(),
                match.start(2),
            )
        )
    return modules


def gather_files(roots, git_root=None, git_base=None, exclude_globs=()):
    allowed_roots = [Path(root).resolve() for root in roots]
    if git_root and git_base:
        repo = Path(git_root).resolve()
        changed = set()
        for command in (
            [
                "git", "diff", "--name-only", "--diff-filter=ACMRTUXB",
                git_base, "--",
            ],
            ["git", "ls-files", "--others", "--exclude-standard"],
        ):
            output = subprocess.check_output(
                command, cwd=str(repo), text=True, encoding="utf-8"
            )
            changed.update(
                (repo / line.strip()).resolve()
                for line in output.splitlines()
                if line.strip()
            )
        return sorted(
            path for path in changed
            if path.is_file()
            and path.suffix.lower() in RTL_SUFFIXES
            and any(path == root or root in path.parents for root in allowed_roots)
            and not is_generated_file(path)
            and not is_excluded_file(path, exclude_globs, allowed_roots)
        )

    files = []
    for path in allowed_roots:
        if path.is_file():
            candidates = [path]
        else:
            candidates = [
                p for p in path.rglob("*")
                if p.is_file() and p.suffix.lower() in RTL_SUFFIXES
            ]
        files.extend(
            p for p in candidates
            if not is_generated_file(p)
            and not is_excluded_file(p, exclude_globs, (path,))
        )
    return sorted(set(files))


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", action="append", required=True)
    parser.add_argument("--git-root")
    parser.add_argument("--git-base")
    parser.add_argument("--exclude-glob", action="append", default=[])
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--json-out")
    args = parser.parse_args(argv)

    if bool(args.git_root) != bool(args.git_base):
        parser.error("--git-root and --git-base must be supplied together")
    files = gather_files(
        args.root,
        args.git_root,
        args.git_base,
        tuple(args.exclude_glob),
    )
    modules = []
    for path in files:
        modules.extend(scan_file(path))

    violations = [m for m in modules if m["violations"]]
    result = {
        "roots": [str(Path(root).resolve()) for root in args.root],
        "git_base": args.git_base,
        "exclude_globs": args.exclude_glob,
        "files_scanned": len(files),
        "modules_scanned": len(modules),
        "violation_count": len(violations),
        "violations": violations,
        "role_counts": dict(Counter(m["role"] or "missing" for m in modules)),
    }
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    print(text)
    return 1 if args.strict and violations else 0


if __name__ == "__main__":
    sys.exit(main())
