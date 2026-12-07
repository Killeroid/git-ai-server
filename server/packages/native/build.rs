fn main() {
    // The napi linker setup is only needed for the addon; `--no-default-features` builds plain Rust.
    if std::env::var_os("CARGO_FEATURE_ADDON").is_some() {
        napi_build::setup();
    }
}
