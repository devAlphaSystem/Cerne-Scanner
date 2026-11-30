;; Grey conversion and 5x5 Gaussian blur exactly as OpenCV computes them for 8-bit rasters.
;;
;; cvtColor RGB(A)2GRAY: grey = (R * 9798 + G * 19235 + B * 3735 + 16384) >> 15.
;; GaussianBlur 5x5 with sigma 0 on CV_8U takes the bit-exact fixed-point path, whose kernel is the binomial
;; [1 4 6 4 1] / 16 on each axis: the row sums are exact in 16 bits, and the column sum is rounded once,
;; blur = (sum + 128) >> 8. Borders are BORDER_REFLECT_101; the caller passes, for every row, the five source
;; rows of its column window, and the row pass mirrors columns itself.
(module
  (memory (export "memory") 1)

  ;; grey[i] from interleaved pixels of `channels` bytes (3 or 4) whose first three are R, G, B.
  (func (export "grey") (param $src i32) (param $dst i32) (param $count i32) (param $channels i32)
    (local $end i32)
    (local.set $end (i32.add (local.get $dst) (local.get $count)))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $dst) (local.get $end)))
        (i32.store8 (local.get $dst)
          (i32.shr_u
            (i32.add
              (i32.add
                (i32.mul (i32.load8_u (local.get $src)) (i32.const 9798))
                (i32.mul (i32.load8_u offset=1 (local.get $src)) (i32.const 19235)))
              (i32.add (i32.mul (i32.load8_u offset=2 (local.get $src)) (i32.const 3735)) (i32.const 16384)))
            (i32.const 15)))
        (local.set $src (i32.add (local.get $src) (local.get $channels)))
        (local.set $dst (i32.add (local.get $dst) (i32.const 1)))
        (br $next))))

  ;; Mirrors a column index with BORDER_REFLECT_101 (the image is at least one column wide).
  (func $reflect (param $x i32) (param $n i32) (result i32)
    (if (i32.eq (local.get $n) (i32.const 1)) (then (return (i32.const 0))))
    (block $done
      (loop $again
        (if (i32.lt_s (local.get $x) (i32.const 0)) (then (local.set $x (i32.sub (i32.const 0) (local.get $x))) (br $again)))
        (if (i32.ge_s (local.get $x) (local.get $n)) (then (local.set $x (i32.sub (i32.sub (i32.shl (local.get $n) (i32.const 1)) (i32.const 2)) (local.get $x))) (br $again)))))
    (local.get $x))

  ;; One 16-bit row sum s[x-2] + 4 s[x-1] + 6 s[x] + 4 s[x+1] + s[x+2] for every row; dst rows are 2 * width bytes.
  (func (export "rows") (param $src i32) (param $dst i32) (param $width i32) (param $height i32)
    (local $y i32) (local $x i32) (local $row i32) (local $out i32) (local $p i32)
    (local $simdEnd i32)
    ;; vector steps cover x in [2, simdEnd), simdEnd = 2 + 8 * floor((width - 4) / 8) when width >= 12
    (local.set $simdEnd (select (i32.add (i32.const 2) (i32.shl (i32.shr_u (i32.sub (local.get $width) (i32.const 4)) (i32.const 3)) (i32.const 3))) (i32.const 2) (i32.ge_s (local.get $width) (i32.const 12))))
    (block $rowsDone
      (loop $rowLoop
        (br_if $rowsDone (i32.ge_u (local.get $y) (local.get $height)))
        (local.set $row (i32.add (local.get $src) (i32.mul (local.get $y) (local.get $width))))
        (local.set $out (i32.add (local.get $dst) (i32.shl (i32.mul (local.get $y) (local.get $width)) (i32.const 1))))
        (local.set $x (i32.const 2))
        (block $simdDone
          (loop $simd
            (br_if $simdDone (i32.ge_s (local.get $x) (local.get $simdEnd)))
            (local.set $p (i32.add (local.get $row) (local.get $x)))
            (v128.store (i32.add (local.get $out) (i32.shl (local.get $x) (i32.const 1)))
              (i16x8.add
                (i16x8.add (v128.load8x8_u (i32.sub (local.get $p) (i32.const 2))) (v128.load8x8_u offset=2 (local.get $p)))
                (i16x8.add
                  (i16x8.shl (i16x8.add (v128.load8x8_u (i32.sub (local.get $p) (i32.const 1))) (v128.load8x8_u offset=1 (local.get $p))) (i32.const 2))
                  (i16x8.mul (v128.load8x8_u (local.get $p)) (i16x8.splat (i32.const 6))))))
            (local.set $x (i32.add (local.get $x) (i32.const 8)))
            (br $simd)))
        ;; scalar: the two first columns and everything from simdEnd on, with mirrored neighbours
        (local.set $x (i32.const 0))
        (block $scalarDone
          (loop $scalar
            (br_if $scalarDone (i32.ge_s (local.get $x) (local.get $width)))
            (if (i32.and (i32.ge_s (local.get $x) (i32.const 2)) (i32.lt_s (local.get $x) (local.get $simdEnd)))
              (then (local.set $x (local.get $simdEnd)) (br $scalar)))
            (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $x) (i32.const 1)))
              (i32.add
                (i32.add
                  (i32.load8_u (i32.add (local.get $row) (call $reflect (i32.sub (local.get $x) (i32.const 2)) (local.get $width))))
                  (i32.load8_u (i32.add (local.get $row) (call $reflect (i32.add (local.get $x) (i32.const 2)) (local.get $width)))))
                (i32.add
                  (i32.shl
                    (i32.add
                      (i32.load8_u (i32.add (local.get $row) (call $reflect (i32.sub (local.get $x) (i32.const 1)) (local.get $width))))
                      (i32.load8_u (i32.add (local.get $row) (call $reflect (i32.add (local.get $x) (i32.const 1)) (local.get $width)))))
                    (i32.const 2))
                  (i32.mul (i32.load8_u (i32.add (local.get $row) (local.get $x))) (i32.const 6)))))
            (local.set $x (i32.add (local.get $x) (i32.const 1)))
            (br $scalar)))
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $rowLoop))))

  ;; Column pass: for row y, `table` holds the five source row indices (i32) of its window, already mirrored.
  ;; dst[y][x] = (r0 + 4 r1 + 6 r2 + 4 r3 + r4 + 128) >> 8 over the 16-bit row sums.
  (func (export "cols") (param $src i32) (param $dst i32) (param $width i32) (param $height i32) (param $table i32)
    (local $y i32) (local $x i32) (local $stride i32) (local $a i32) (local $b i32) (local $c i32) (local $d i32) (local $e i32) (local $o i32) (local $sum v128)
    (local.set $stride (i32.shl (local.get $width) (i32.const 1)))
    (block $rowsDone
      (loop $rowLoop
        (br_if $rowsDone (i32.ge_u (local.get $y) (local.get $height)))
        (local.set $a (i32.add (local.get $src) (i32.mul (i32.load (local.get $table)) (local.get $stride))))
        (local.set $b (i32.add (local.get $src) (i32.mul (i32.load offset=4 (local.get $table)) (local.get $stride))))
        (local.set $c (i32.add (local.get $src) (i32.mul (i32.load offset=8 (local.get $table)) (local.get $stride))))
        (local.set $d (i32.add (local.get $src) (i32.mul (i32.load offset=12 (local.get $table)) (local.get $stride))))
        (local.set $e (i32.add (local.get $src) (i32.mul (i32.load offset=16 (local.get $table)) (local.get $stride))))
        (local.set $o (i32.add (local.get $dst) (i32.mul (local.get $y) (local.get $width))))
        (local.set $x (i32.const 0))
        (block $xDone
          (loop $xs
            (br_if $xDone (i32.ge_u (local.get $x) (local.get $stride)))
            (local.set $sum
              (i16x8.add
                (i16x8.add (v128.load (i32.add (local.get $a) (local.get $x))) (v128.load (i32.add (local.get $e) (local.get $x))))
                (i16x8.add
                  (i16x8.shl (i16x8.add (v128.load (i32.add (local.get $b) (local.get $x))) (v128.load (i32.add (local.get $d) (local.get $x)))) (i32.const 2))
                  (i16x8.mul (v128.load (i32.add (local.get $c) (local.get $x))) (i16x8.splat (i32.const 6))))))
            (local.set $sum (i16x8.shr_u (i16x8.add (local.get $sum) (i16x8.splat (i32.const 128))) (i32.const 8)))
            (v128.store64_lane 0 (i32.add (local.get $o) (i32.shr_u (local.get $x) (i32.const 1))) (i8x16.narrow_i16x8_u (local.get $sum) (local.get $sum)))
            (local.set $x (i32.add (local.get $x) (i32.const 16)))
            (br $xs)))
        (local.set $table (i32.add (local.get $table) (i32.const 20)))
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $rowLoop))))
)
