;; Exact libvips hist_local (CLAHE) for max_slope 1 and 2, the same algorithm as raster-worker.ts:
;; per-column bin counts and occupancy bitmaps, van Herk / Gil-Werman block prefix and suffix ORs over
;; the window width, and a per-pixel popcount query. Every address below is a byte offset that the caller
;; computes; the module owns no layout of its own.
;;
;; Layouts (all 16-byte aligned):
;;   counts  width * 256 bytes, one count per column and grey level
;;   occ     width * 32 * planes bytes: per column, plane 0 ("one or more") as 8 i32 words, then plane 1 ("two or more")
;;   pre/suf span * 32 * planes bytes, same per-column layout
;;   colOf   span i32 values, each the byte offset of a mirrored column inside occ
;;   mask    256 * 32 bytes: for grey level t, the bitmap of levels 0..t
;;   scale   area + 1 bytes: floor(255 * s / area)
(module
  (memory (export "memory") 1)

  ;; Adds one source row (strided by `bands`) to the per-column counts and bitmaps.
  (func (export "addRow") (param $row i32) (param $bands i32) (param $width i32) (param $counts i32) (param $occ i32) (param $colBytes i32) (param $planes i32)
    (local $c i32) (local $v i32) (local $idx i32) (local $n i32) (local $addr i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $c) (local.get $width)))
        (local.set $v (i32.load8_u (local.get $row)))
        (local.set $idx (i32.add (local.get $counts) (i32.or (i32.shl (local.get $c) (i32.const 8)) (local.get $v))))
        (local.set $n (i32.add (i32.load8_u (local.get $idx)) (i32.const 1)))
        (i32.store8 (local.get $idx) (local.get $n))
        (if (i32.le_u (local.get $n) (local.get $planes))
          (then
            (local.set $addr (i32.add (i32.add (local.get $occ) (i32.mul (local.get $c) (local.get $colBytes)))
                                      (i32.add (i32.shl (i32.sub (local.get $n) (i32.const 1)) (i32.const 5)) (i32.shl (i32.shr_u (local.get $v) (i32.const 5)) (i32.const 2)))))
            (i32.store (local.get $addr) (i32.or (i32.load (local.get $addr)) (i32.shl (i32.const 1) (i32.and (local.get $v) (i32.const 31)))))))
        (local.set $row (i32.add (local.get $row) (local.get $bands)))
        (local.set $c (i32.add (local.get $c) (i32.const 1)))
        (br $next))))

  ;; Moves every column window down one row: removes row `out`, adds row `in`.
  (func (export "slideRow") (param $out i32) (param $in i32) (param $bands i32) (param $width i32) (param $counts i32) (param $occ i32) (param $colBytes i32) (param $planes i32)
    (local $c i32) (local $a i32) (local $b i32) (local $idx i32) (local $n i32) (local $col i32) (local $addr i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $c) (local.get $width)))
        (local.set $a (i32.load8_u (local.get $out)))
        (local.set $b (i32.load8_u (local.get $in)))
        (if (i32.ne (local.get $a) (local.get $b))
          (then
            (local.set $col (i32.add (local.get $occ) (i32.mul (local.get $c) (local.get $colBytes))))
            (local.set $idx (i32.add (local.get $counts) (i32.or (i32.shl (local.get $c) (i32.const 8)) (local.get $a))))
            (local.set $n (i32.load8_u (local.get $idx)))
            (i32.store8 (local.get $idx) (i32.sub (local.get $n) (i32.const 1)))
            (if (i32.le_u (local.get $n) (local.get $planes))
              (then
                (local.set $addr (i32.add (local.get $col) (i32.add (i32.shl (i32.sub (local.get $n) (i32.const 1)) (i32.const 5)) (i32.shl (i32.shr_u (local.get $a) (i32.const 5)) (i32.const 2)))))
                (i32.store (local.get $addr) (i32.and (i32.load (local.get $addr)) (i32.xor (i32.shl (i32.const 1) (i32.and (local.get $a) (i32.const 31))) (i32.const -1))))))
            (local.set $idx (i32.add (local.get $counts) (i32.or (i32.shl (local.get $c) (i32.const 8)) (local.get $b))))
            (local.set $n (i32.add (i32.load8_u (local.get $idx)) (i32.const 1)))
            (i32.store8 (local.get $idx) (local.get $n))
            (if (i32.le_u (local.get $n) (local.get $planes))
              (then
                (local.set $addr (i32.add (local.get $col) (i32.add (i32.shl (i32.sub (local.get $n) (i32.const 1)) (i32.const 5)) (i32.shl (i32.shr_u (local.get $b) (i32.const 5)) (i32.const 2)))))
                (i32.store (local.get $addr) (i32.or (i32.load (local.get $addr)) (i32.shl (i32.const 1) (i32.and (local.get $b) (i32.const 31)))))))))
        (local.set $out (i32.add (local.get $out) (local.get $bands)))
        (local.set $in (i32.add (local.get $in) (local.get $bands)))
        (local.set $c (i32.add (local.get $c) (i32.const 1)))
        (br $next))))

  ;; Block prefix and suffix ORs of the column bitmaps, slope 1 (32 bytes per column).
  (func (export "passesOne") (param $occ i32) (param $colOf i32) (param $pre i32) (param $suf i32) (param $span i32) (param $winW i32)
    (local $start i32) (local $end i32) (local $x i32) (local $src i32) (local $a0 v128) (local $a1 v128)
    (block $blocksDone
      (loop $block
        (br_if $blocksDone (i32.ge_u (local.get $start) (local.get $span)))
        (local.set $end (select (i32.add (local.get $start) (local.get $winW)) (local.get $span) (i32.lt_u (i32.add (local.get $start) (local.get $winW)) (local.get $span))))
        ;; prefix
        (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $start) (i32.const 2))))))
        (local.set $a0 (v128.load (local.get $src)))
        (local.set $a1 (v128.load offset=16 (local.get $src)))
        (v128.store (i32.add (local.get $pre) (i32.shl (local.get $start) (i32.const 5))) (local.get $a0))
        (v128.store offset=16 (i32.add (local.get $pre) (i32.shl (local.get $start) (i32.const 5))) (local.get $a1))
        (local.set $x (i32.add (local.get $start) (i32.const 1)))
        (block $preDone
          (loop $preNext
            (br_if $preDone (i32.ge_u (local.get $x) (local.get $end)))
            (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $x) (i32.const 2))))))
            (local.set $a0 (v128.or (local.get $a0) (v128.load (local.get $src))))
            (local.set $a1 (v128.or (local.get $a1) (v128.load offset=16 (local.get $src))))
            (v128.store (i32.add (local.get $pre) (i32.shl (local.get $x) (i32.const 5))) (local.get $a0))
            (v128.store offset=16 (i32.add (local.get $pre) (i32.shl (local.get $x) (i32.const 5))) (local.get $a1))
            (local.set $x (i32.add (local.get $x) (i32.const 1)))
            (br $preNext)))
        ;; suffix
        (local.set $x (i32.sub (local.get $end) (i32.const 1)))
        (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $x) (i32.const 2))))))
        (local.set $a0 (v128.load (local.get $src)))
        (local.set $a1 (v128.load offset=16 (local.get $src)))
        (v128.store (i32.add (local.get $suf) (i32.shl (local.get $x) (i32.const 5))) (local.get $a0))
        (v128.store offset=16 (i32.add (local.get $suf) (i32.shl (local.get $x) (i32.const 5))) (local.get $a1))
        (block $sufDone
          (loop $sufNext
            (br_if $sufDone (i32.le_s (local.get $x) (local.get $start)))
            (local.set $x (i32.sub (local.get $x) (i32.const 1)))
            (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $x) (i32.const 2))))))
            (local.set $a0 (v128.or (local.get $a0) (v128.load (local.get $src))))
            (local.set $a1 (v128.or (local.get $a1) (v128.load offset=16 (local.get $src))))
            (v128.store (i32.add (local.get $suf) (i32.shl (local.get $x) (i32.const 5))) (local.get $a0))
            (v128.store offset=16 (i32.add (local.get $suf) (i32.shl (local.get $x) (i32.const 5))) (local.get $a1))
            (br $sufNext)))
        (local.set $start (local.get $end))
        (br $block))))

  ;; Block prefix and suffix "one or more" and "two or more" bitmaps, slope 2 (64 bytes per column).
  (func (export "passesTwo") (param $occ i32) (param $colOf i32) (param $pre i32) (param $suf i32) (param $span i32) (param $winW i32)
    (local $start i32) (local $end i32) (local $x i32) (local $src i32) (local $dst i32)
    (local $p0 v128) (local $p1 v128) (local $q0 v128) (local $q1 v128) (local $c0 v128) (local $c1 v128)
    (block $blocksDone
      (loop $block
        (br_if $blocksDone (i32.ge_u (local.get $start) (local.get $span)))
        (local.set $end (select (i32.add (local.get $start) (local.get $winW)) (local.get $span) (i32.lt_u (i32.add (local.get $start) (local.get $winW)) (local.get $span))))
        ;; prefix
        (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $start) (i32.const 2))))))
        (local.set $p0 (v128.load (local.get $src)))
        (local.set $p1 (v128.load offset=16 (local.get $src)))
        (local.set $q0 (v128.load offset=32 (local.get $src)))
        (local.set $q1 (v128.load offset=48 (local.get $src)))
        (local.set $dst (i32.add (local.get $pre) (i32.shl (local.get $start) (i32.const 6))))
        (v128.store (local.get $dst) (local.get $p0))
        (v128.store offset=16 (local.get $dst) (local.get $p1))
        (v128.store offset=32 (local.get $dst) (local.get $q0))
        (v128.store offset=48 (local.get $dst) (local.get $q1))
        (local.set $x (i32.add (local.get $start) (i32.const 1)))
        (block $preDone
          (loop $preNext
            (br_if $preDone (i32.ge_u (local.get $x) (local.get $end)))
            (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $x) (i32.const 2))))))
            (local.set $c0 (v128.load (local.get $src)))
            (local.set $c1 (v128.load offset=16 (local.get $src)))
            (local.set $q0 (v128.or (v128.or (local.get $q0) (v128.load offset=32 (local.get $src))) (v128.and (local.get $p0) (local.get $c0))))
            (local.set $q1 (v128.or (v128.or (local.get $q1) (v128.load offset=48 (local.get $src))) (v128.and (local.get $p1) (local.get $c1))))
            (local.set $p0 (v128.or (local.get $p0) (local.get $c0)))
            (local.set $p1 (v128.or (local.get $p1) (local.get $c1)))
            (local.set $dst (i32.add (local.get $pre) (i32.shl (local.get $x) (i32.const 6))))
            (v128.store (local.get $dst) (local.get $p0))
            (v128.store offset=16 (local.get $dst) (local.get $p1))
            (v128.store offset=32 (local.get $dst) (local.get $q0))
            (v128.store offset=48 (local.get $dst) (local.get $q1))
            (local.set $x (i32.add (local.get $x) (i32.const 1)))
            (br $preNext)))
        ;; suffix
        (local.set $x (i32.sub (local.get $end) (i32.const 1)))
        (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $x) (i32.const 2))))))
        (local.set $p0 (v128.load (local.get $src)))
        (local.set $p1 (v128.load offset=16 (local.get $src)))
        (local.set $q0 (v128.load offset=32 (local.get $src)))
        (local.set $q1 (v128.load offset=48 (local.get $src)))
        (local.set $dst (i32.add (local.get $suf) (i32.shl (local.get $x) (i32.const 6))))
        (v128.store (local.get $dst) (local.get $p0))
        (v128.store offset=16 (local.get $dst) (local.get $p1))
        (v128.store offset=32 (local.get $dst) (local.get $q0))
        (v128.store offset=48 (local.get $dst) (local.get $q1))
        (block $sufDone
          (loop $sufNext
            (br_if $sufDone (i32.le_s (local.get $x) (local.get $start)))
            (local.set $x (i32.sub (local.get $x) (i32.const 1)))
            (local.set $src (i32.add (local.get $occ) (i32.load (i32.add (local.get $colOf) (i32.shl (local.get $x) (i32.const 2))))))
            (local.set $c0 (v128.load (local.get $src)))
            (local.set $c1 (v128.load offset=16 (local.get $src)))
            (local.set $q0 (v128.or (v128.or (local.get $q0) (v128.load offset=32 (local.get $src))) (v128.and (local.get $p0) (local.get $c0))))
            (local.set $q1 (v128.or (v128.or (local.get $q1) (v128.load offset=48 (local.get $src))) (v128.and (local.get $p1) (local.get $c1))))
            (local.set $p0 (v128.or (local.get $p0) (local.get $c0)))
            (local.set $p1 (v128.or (local.get $p1) (local.get $c1)))
            (local.set $dst (i32.add (local.get $suf) (i32.shl (local.get $x) (i32.const 6))))
            (v128.store (local.get $dst) (local.get $p0))
            (v128.store offset=16 (local.get $dst) (local.get $p1))
            (v128.store offset=32 (local.get $dst) (local.get $q0))
            (v128.store offset=48 (local.get $dst) (local.get $q1))
            (br $sufNext)))
        (local.set $start (local.get $end))
        (br $block))))

  ;; Sums the 16 byte lanes of `total` and of `below`; returns total in the low 16 bits and below in the high 16 bits.
  (func $sums (param $total v128) (param $below v128) (result i32)
    (local $c v128) (local $d v128) (local $e v128)
    (local.set $c (i32x4.extadd_pairwise_i16x8_u (i16x8.extadd_pairwise_i8x16_u (local.get $total))))
    (local.set $d (i32x4.extadd_pairwise_i16x8_u (i16x8.extadd_pairwise_i8x16_u (local.get $below))))
    ;; e = [c0 + c2, c1 + c3, d0 + d2, d1 + d3]
    (local.set $e (i32x4.add
      (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $c) (local.get $d))
      (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $c) (local.get $d))))
    (local.set $e (i32x4.add (local.get $e) (i8x16.shuffle 4 5 6 7 0 1 2 3 12 13 14 15 8 9 10 11 (local.get $e) (local.get $e))))
    (i32.or (i32x4.extract_lane 0 (local.get $e)) (i32.shl (i32x4.extract_lane 2 (local.get $e)) (i32.const 16))))

  ;; One output row, slope 1: below = occupied bins up to the centre value, total = occupied bins,
  ;; result scale[below + ((centre + 1) * (area - total) >> 8)].
  (func (export "queryOne") (param $src i32) (param $bands i32) (param $width i32) (param $winW i32) (param $area i32) (param $pre i32) (param $suf i32) (param $mask i32) (param $scale i32) (param $dst i32)
    (local $x i32) (local $t i32) (local $l i32) (local $r i32) (local $mk i32) (local $m0 v128) (local $m1 v128) (local $s i32) (local $total i32)
    (local.set $l (local.get $suf))
    (local.set $r (i32.add (local.get $pre) (i32.shl (i32.sub (local.get $winW) (i32.const 1)) (i32.const 5))))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $x) (local.get $width)))
        (local.set $t (i32.load8_u (local.get $src)))
        (local.set $m0 (v128.or (v128.load (local.get $l)) (v128.load (local.get $r))))
        (local.set $m1 (v128.or (v128.load offset=16 (local.get $l)) (v128.load offset=16 (local.get $r))))
        (local.set $mk (i32.add (local.get $mask) (i32.shl (local.get $t) (i32.const 5))))
        (local.set $s (call $sums
          (i8x16.add (i8x16.popcnt (local.get $m0)) (i8x16.popcnt (local.get $m1)))
          (i8x16.add (i8x16.popcnt (v128.and (local.get $m0) (v128.load (local.get $mk)))) (i8x16.popcnt (v128.and (local.get $m1) (v128.load offset=16 (local.get $mk)))))))
        (local.set $total (i32.and (local.get $s) (i32.const 0xffff)))
        (i32.store8 (local.get $dst)
          (i32.load8_u (i32.add (local.get $scale)
            (i32.add (i32.shr_u (local.get $s) (i32.const 16))
                     (i32.shr_s (i32.mul (i32.add (local.get $t) (i32.const 1)) (i32.sub (local.get $area) (local.get $total))) (i32.const 8))))))
        (local.set $src (i32.add (local.get $src) (local.get $bands)))
        (local.set $dst (i32.add (local.get $dst) (local.get $bands)))
        (local.set $l (i32.add (local.get $l) (i32.const 32)))
        (local.set $r (i32.add (local.get $r) (i32.const 32)))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br $next))))

  ;; One output row, slope 2, where every bin contributes min(count, 2). At a block start the window is one
  ;; whole block, so only the prefix applies (the suffix covers the same columns).
  (func (export "queryTwo") (param $src i32) (param $bands i32) (param $width i32) (param $winW i32) (param $area i32) (param $pre i32) (param $suf i32) (param $mask i32) (param $scale i32) (param $dst i32)
    (local $x i32) (local $t i32) (local $l i32) (local $r i32) (local $mk i32) (local $phase i32) (local $s i32) (local $total i32)
    (local $m0 v128) (local $m1 v128) (local $n0 v128) (local $n1 v128) (local $so0 v128) (local $so1 v128) (local $po0 v128) (local $po1 v128) (local $k0 v128) (local $k1 v128)
    (local.set $l (local.get $suf))
    (local.set $r (i32.add (local.get $pre) (i32.shl (i32.sub (local.get $winW) (i32.const 1)) (i32.const 6))))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $x) (local.get $width)))
        (local.set $t (i32.load8_u (local.get $src)))
        (local.set $po0 (v128.load (local.get $r)))
        (local.set $po1 (v128.load offset=16 (local.get $r)))
        (if (i32.eqz (local.get $phase))
          (then
            (local.set $m0 (local.get $po0))
            (local.set $m1 (local.get $po1))
            (local.set $n0 (v128.load offset=32 (local.get $r)))
            (local.set $n1 (v128.load offset=48 (local.get $r))))
          (else
            (local.set $so0 (v128.load (local.get $l)))
            (local.set $so1 (v128.load offset=16 (local.get $l)))
            (local.set $m0 (v128.or (local.get $so0) (local.get $po0)))
            (local.set $m1 (v128.or (local.get $so1) (local.get $po1)))
            (local.set $n0 (v128.or (v128.or (v128.load offset=32 (local.get $l)) (v128.load offset=32 (local.get $r))) (v128.and (local.get $so0) (local.get $po0))))
            (local.set $n1 (v128.or (v128.or (v128.load offset=48 (local.get $l)) (v128.load offset=48 (local.get $r))) (v128.and (local.get $so1) (local.get $po1))))))
        (local.set $mk (i32.add (local.get $mask) (i32.shl (local.get $t) (i32.const 5))))
        (local.set $k0 (v128.load (local.get $mk)))
        (local.set $k1 (v128.load offset=16 (local.get $mk)))
        (local.set $s (call $sums
          (i8x16.add (i8x16.add (i8x16.popcnt (local.get $m0)) (i8x16.popcnt (local.get $m1))) (i8x16.add (i8x16.popcnt (local.get $n0)) (i8x16.popcnt (local.get $n1))))
          (i8x16.add
            (i8x16.add (i8x16.popcnt (v128.and (local.get $m0) (local.get $k0))) (i8x16.popcnt (v128.and (local.get $m1) (local.get $k1))))
            (i8x16.add (i8x16.popcnt (v128.and (local.get $n0) (local.get $k0))) (i8x16.popcnt (v128.and (local.get $n1) (local.get $k1)))))))
        (local.set $total (i32.and (local.get $s) (i32.const 0xffff)))
        (i32.store8 (local.get $dst)
          (i32.load8_u (i32.add (local.get $scale)
            (i32.add (i32.shr_u (local.get $s) (i32.const 16))
                     (i32.shr_s (i32.mul (i32.add (local.get $t) (i32.const 1)) (i32.sub (local.get $area) (local.get $total))) (i32.const 8))))))
        (local.set $phase (i32.add (local.get $phase) (i32.const 1)))
        (if (i32.eq (local.get $phase) (local.get $winW)) (then (local.set $phase (i32.const 0))))
        (local.set $src (i32.add (local.get $src) (local.get $bands)))
        (local.set $dst (i32.add (local.get $dst) (local.get $bands)))
        (local.set $l (i32.add (local.get $l) (i32.const 64)))
        (local.set $r (i32.add (local.get $r) (i32.const 64)))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br $next))))
)
