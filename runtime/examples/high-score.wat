(module
  (func (export "step") (param i32 i32) (result i32)
    local.get 1
    local.get 0
    local.get 1
    local.get 0
    i32.gt_s
    select))
