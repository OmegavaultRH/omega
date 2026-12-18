//! ink-meter: rewrite a wasm so that each executed operator adds its Stylus ink price to the
//! exported mutable i64 global `__ink` and increments `__ops`.
//!
//! Prices transcribed from OffchainLabs/nitro `crates/prover/src/programs/meter.rs::pricing_v1`
//! (fetched 2026-12-14, sha256 9f03aa2f…4705). Host-I/O ink, memory pricing and EVM-side call
//! overheads are NOT modelled here; the driver adds them separately and labels them estimates.
use std::{env, fs};
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasm_encoder::*;
use wasmparser::{Operator, Parser, Payload, TypeRef};

fn price(op: &Operator, fn_inputs: &dyn Fn(u32) -> u64, ty_inputs: &dyn Fn(u32) -> u64) -> u64 {
    use Operator::*;
    match op {
        Unreachable | Return | Nop | I32Const { .. } | I64Const { .. } => 1,
        Drop => 9,
        Block { .. } | Loop { .. } | Else | End => 1,
        Br { .. } | BrIf { .. } | If { .. } => 765,
        Select => 1250,
        Call { function_index } => 3800 + 400 * fn_inputs(*function_index),
        LocalGet { .. } | LocalTee { .. } => 75,
        LocalSet { .. } => 210,
        GlobalGet { .. } => 225,
        GlobalSet { .. } => 575,
        I32Load { .. } | I32Load8S { .. } | I32Load8U { .. } | I32Load16S { .. } | I32Load16U { .. } => 670,
        I64Load { .. } | I64Load8S { .. } | I64Load8U { .. } | I64Load16S { .. } | I64Load16U { .. }
        | I64Load32S { .. } | I64Load32U { .. } => 680,
        I32Store { .. } | I32Store8 { .. } | I32Store16 { .. } => 825,
        I64Store { .. } | I64Store8 { .. } | I64Store16 { .. } | I64Store32 { .. } => 950,
        MemorySize { .. } => 3000,
        MemoryGrow { .. } => 8050,
        I32Eqz | I32Eq | I32Ne | I32LtS | I32LtU | I32GtS | I32GtU | I32LeS | I32LeU | I32GeS | I32GeU => 170,
        I64Eqz | I64Eq | I64Ne | I64LtS | I64LtU | I64GtS | I64GtU | I64LeS | I64LeU | I64GeS | I64GeU => 225,
        I32Clz | I32Ctz => 210,
        I32Add | I32Sub => 70,
        I32Mul => 160,
        I32DivS | I32DivU | I32RemS | I32RemU => 1120,
        I32And | I32Or | I32Xor | I32Shl | I32ShrS | I32ShrU | I32Rotl | I32Rotr => 70,
        I64Clz | I64Ctz => 210,
        I64Add | I64Sub => 100,
        I64Mul => 160,
        I64DivS | I64DivU | I64RemS | I64RemU => 1270,
        I64And | I64Or | I64Xor | I64Shl | I64ShrS | I64ShrU | I64Rotl | I64Rotr => 100,
        I32Popcnt => 2650,
        I64Popcnt => 6000,
        I32WrapI64 | I64ExtendI32S | I64ExtendI32U => 100,
        I32Extend8S | I32Extend16S | I64Extend8S | I64Extend16S | I64Extend32S => 100,
        MemoryCopy { .. } | MemoryFill { .. } => 950,
        BrTable { targets } => 2400 + 325 * targets.len() as u64,
        CallIndirect { type_index, .. } => 13610 + 650 * ty_inputs(*type_index),
        other => panic!("operator not priced / not allowed in Stylus: {other:?}"),
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    assert!(args.len() == 3, "usage: ink-meter <in.wasm> <out.wasm>");
    let input = fs::read(&args[1]).expect("read");

    // Pass 1: collect type arities and function -> type mapping.
    let mut type_inputs: Vec<u64> = vec![];
    let mut func_types: Vec<u32> = vec![];
    let mut n_globals = 0u32;
    for p in Parser::new(0).parse_all(&input) {
        match p.unwrap() {
            Payload::TypeSection(r) => {
                for rg in r {
                    for st in rg.unwrap().into_types() {
                        let f = st.unwrap_func();
                        type_inputs.push(f.params().len() as u64);
                    }
                }
            }
            Payload::ImportSection(r) => {
                for imp in r.into_imports() {
                    let imp = imp.unwrap();
                    match imp.ty {
                        TypeRef::Func(t) => func_types.push(t),
                        TypeRef::Global(_) => n_globals += 1,
                        _ => {}
                    }
                }
            }
            Payload::FunctionSection(r) => {
                for t in r {
                    func_types.push(t.unwrap());
                }
            }
            Payload::GlobalSection(r) => n_globals += r.count(),
            _ => {}
        }
    }
    let ink_g = n_globals;
    let ops_g = n_globals + 1;
    let fn_inputs = |i: u32| type_inputs[func_types[i as usize] as usize];
    let ty_inputs = |i: u32| type_inputs[i as usize];

    let mut re = RoundtripReencoder;
    let mut module = Module::new();
    let mut code = CodeSection::new();
    let mut remaining = 0u32;
    for p in Parser::new(0).parse_all(&input) {
        let p = p.unwrap();
        match &p {
            Payload::GlobalSection(r) => {
                let mut gs = GlobalSection::new();
                re.parse_global_section(&mut gs, r.clone()).unwrap();
                for _ in 0..2 {
                    gs.global(GlobalType { val_type: ValType::I64, mutable: true, shared: false }, &ConstExpr::i64_const(0));
                }
                module.section(&gs);
            }
            Payload::ExportSection(r) => {
                let mut es = ExportSection::new();
                re.parse_export_section(&mut es, r.clone()).unwrap();
                es.export("__ink", ExportKind::Global, ink_g);
                es.export("__ops", ExportKind::Global, ops_g);
                module.section(&es);
            }
            Payload::CodeSectionStart { count, .. } => {
                remaining = *count;
            }
            Payload::CodeSectionEntry(body) => {
                let mut locals = vec![];
                for l in body.get_locals_reader().unwrap() {
                    let (n, t) = l.unwrap();
                    locals.push((n, re.val_type(t).unwrap()));
                }
                let mut f = Function::new(locals);
                let mut rd = body.get_operators_reader().unwrap();
                while !rd.eof() {
                    let op = rd.read().unwrap();
                    let cost = price(&op, &fn_inputs, &ty_inputs);
                    f.instruction(&Instruction::GlobalGet(ink_g));
                    f.instruction(&Instruction::I64Const(cost as i64));
                    f.instruction(&Instruction::I64Add);
                    f.instruction(&Instruction::GlobalSet(ink_g));
                    f.instruction(&Instruction::GlobalGet(ops_g));
                    f.instruction(&Instruction::I64Const(1));
                    f.instruction(&Instruction::I64Add);
                    f.instruction(&Instruction::GlobalSet(ops_g));
                    f.instruction(&re.instruction(op).unwrap());
                }
                code.function(&f);
                remaining -= 1;
                if remaining == 0 {
                    module.section(&code);
                }
            }
            Payload::End(_) => {}
            Payload::Version { .. } => {}
            other => {
                if let Some((id, range)) = other.as_section() {
                    module.section(&RawSection { id, data: &input[range] });
                }
            }
        }
    }
    fs::write(&args[2], module.finish()).expect("write");
    eprintln!("instrumented: ink global {ink_g}, ops global {ops_g}");
}
