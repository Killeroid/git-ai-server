//! Owned by T06. Thin glue over the pinned upstream git-ai crate (09 section 5.4, section 10.8 TS2).
//!
//! The modules below hold no business logic: they call upstream functions and convert their results to the
//! JSON shapes `@gitai/compat` exposes. They are free of napi so `cargo test --no-default-features` runs without
//! a Node host; `binding.rs` (feature `addon`) adapts them to JavaScript.

use std::cell::{Cell, RefCell};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Once;

pub mod canonical;
pub mod ignore;
pub mod metrics;
pub mod notes;
pub mod repo;
pub mod session;

#[cfg(feature = "addon")]
pub mod binding;

/// The `code` of an error thrown into JavaScript; `@gitai/compat` surfaces it as `CompatError.code`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidNote,
    InvalidBatch,
    /// A panic inside the addon, caught at the boundary (09 section 5.4).
    Native,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::InvalidNote => "InvalidNote",
            ErrorCode::InvalidBatch => "InvalidBatch",
            ErrorCode::Native => "Native",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeError {
    pub code: ErrorCode,
    pub message: String,
}

impl NativeError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

thread_local! {
    /// Whether the current thread is inside `guard`.
    static IN_GUARD: Cell<bool> = const { Cell::new(false) };
    /// `file:line` of the last panic caught by `guard` on this thread (a source location, never client input).
    static PANIC_LOCATION: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Installs, once, a panic hook that stays quiet for panics inside `guard` (Rust's default report prints the
/// panic message, which can quote client input such as note text, to stderr outside the structured logs) and
/// only records their location; every other panic goes to the previous hook unchanged.
fn install_panic_hook() {
    static HOOK: Once = Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if IN_GUARD.with(Cell::get) {
                let location = info.location().map(|l| format!("{}:{}", l.file(), l.line()));
                PANIC_LOCATION.with(|cell| *cell.borrow_mut() = location);
            } else {
                previous(info);
            }
        }));
    });
}

/// Runs `f`, turning a panic into a `Native` error so no client input can unwind into Node. The message keeps
/// a literal (`&'static str`) panic message and the panic's source location; a formatted message is dropped,
/// because it can quote client input.
pub fn guard<T>(f: impl FnOnce() -> Result<T, NativeError>) -> Result<T, NativeError> {
    install_panic_hook();
    let outer = IN_GUARD.with(|flag| flag.replace(true));
    PANIC_LOCATION.with(|cell| cell.borrow_mut().take());
    let result = catch_unwind(AssertUnwindSafe(f));
    IN_GUARD.with(|flag| flag.set(outer));
    result.unwrap_or_else(|payload| {
        let detail = payload
            .downcast_ref::<&str>()
            .copied()
            .unwrap_or("panic with a formatted message");
        let location = PANIC_LOCATION
            .with(|cell| cell.borrow_mut().take())
            .unwrap_or_else(|| "unknown".into());
        Err(NativeError::new(
            ErrorCode::Native,
            format!("internal error: {detail} at {location}"),
        ))
    })
}
