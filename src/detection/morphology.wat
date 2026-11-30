;; Separable rectangular dilation and erosion of 8-bit rasters, 16 pixels per step.
;;
;; OpenCV's morphologyEx with a rectangular kernel, a centred anchor and BORDER_CONSTANT with
;; morphologyDefaultBorderValue() treats pixels outside the image as 0 for dilation and 255 for erosion:
;; the identity of max and min, so every output is the max (or min) over the window clipped to the image.
;; A rectangular window is the product of a row window and a column window, so a row pass followed by a
;; column pass gives the same result.
;;
;; Buffers: rows are `width` bytes apart; every buffer needs 16 bytes of slack after its last row, because the
;; last step of a row may write past its end (into the next row, which is written afterwards, or the slack).
;; `pad` is a scratch row of width + 2 * radius + 16 bytes.
(module
  (memory (export "memory") 1)

  ;; dst[y][x] = op over src[y][x - radius .. x + radius] clipped to the row; op 0 = max (dilate), 1 = min (erode).
  (func (export "rows") (param $src i32) (param $dst i32) (param $pad i32) (param $width i32) (param $height i32) (param $radius i32) (param $op i32)
    (local $y i32) (local $x i32) (local $k i32) (local $fill i32) (local $acc v128) (local $p i32) (local $span i32)
    (local.set $fill (select (i32.const 255) (i32.const 0) (local.get $op)))
    (local.set $span (i32.add (i32.shl (local.get $radius) (i32.const 1)) (i32.const 1)))
    ;; both ends of the padded row hold the identity of the operation
    (memory.fill (local.get $pad) (local.get $fill) (i32.add (i32.add (local.get $width) (i32.shl (local.get $radius) (i32.const 1))) (i32.const 16)))
    (block $rowsDone
      (loop $row
        (br_if $rowsDone (i32.ge_u (local.get $y) (local.get $height)))
        (memory.copy (i32.add (local.get $pad) (local.get $radius)) (i32.add (local.get $src) (i32.mul (local.get $y) (local.get $width))) (local.get $width))
        (local.set $x (i32.const 0))
        (block $xDone
          (loop $xs
            (br_if $xDone (i32.ge_u (local.get $x) (local.get $width)))
            (local.set $p (i32.add (local.get $pad) (local.get $x)))
            (local.set $acc (v128.load (local.get $p)))
            (local.set $k (i32.const 1))
            (block $kDone
              (loop $ks
                (br_if $kDone (i32.ge_u (local.get $k) (local.get $span)))
                (if (local.get $op)
                  (then (local.set $acc (i8x16.min_u (local.get $acc) (v128.load (i32.add (local.get $p) (local.get $k))))))
                  (else (local.set $acc (i8x16.max_u (local.get $acc) (v128.load (i32.add (local.get $p) (local.get $k)))))))
                (local.set $k (i32.add (local.get $k) (i32.const 1)))
                (br $ks)))
            (v128.store (i32.add (i32.add (local.get $dst) (i32.mul (local.get $y) (local.get $width))) (local.get $x)) (local.get $acc))
            (local.set $x (i32.add (local.get $x) (i32.const 16)))
            (br $xs)))
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $row))))

  ;; dst[y][x] = op over src[y - radius .. y + radius][x] clipped to the image.
  (func (export "cols") (param $src i32) (param $dst i32) (param $width i32) (param $height i32) (param $radius i32) (param $op i32)
    (local $y i32) (local $x i32) (local $k i32) (local $acc v128) (local $base i32) (local $top i32) (local $bottom i32) (local $r i32)
    (block $rowsDone
      (loop $row
        (br_if $rowsDone (i32.ge_u (local.get $y) (local.get $height)))
        (local.set $top (select (i32.sub (local.get $y) (local.get $radius)) (i32.const 0) (i32.ge_s (i32.sub (local.get $y) (local.get $radius)) (i32.const 0))))
        (local.set $bottom (select (i32.add (local.get $y) (local.get $radius)) (i32.sub (local.get $height) (i32.const 1)) (i32.lt_s (i32.add (local.get $y) (local.get $radius)) (local.get $height))))
        (local.set $x (i32.const 0))
        (block $xDone
          (loop $xs
            (br_if $xDone (i32.ge_u (local.get $x) (local.get $width)))
            (local.set $base (i32.add (local.get $src) (local.get $x)))
            (local.set $acc (v128.load (i32.add (local.get $base) (i32.mul (local.get $top) (local.get $width)))))
            (local.set $r (i32.add (local.get $top) (i32.const 1)))
            (block $kDone
              (loop $ks
                (br_if $kDone (i32.gt_s (local.get $r) (local.get $bottom)))
                (if (local.get $op)
                  (then (local.set $acc (i8x16.min_u (local.get $acc) (v128.load (i32.add (local.get $base) (i32.mul (local.get $r) (local.get $width)))))))
                  (else (local.set $acc (i8x16.max_u (local.get $acc) (v128.load (i32.add (local.get $base) (i32.mul (local.get $r) (local.get $width))))))))
                (local.set $r (i32.add (local.get $r) (i32.const 1)))
                (br $ks)))
            (v128.store (i32.add (i32.add (local.get $dst) (i32.mul (local.get $y) (local.get $width))) (local.get $x)) (local.get $acc))
            (local.set $x (i32.add (local.get $x) (i32.const 16)))
            (br $xs)))
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $row))))
)
