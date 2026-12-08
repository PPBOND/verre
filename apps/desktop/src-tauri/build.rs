fn main() {
    for path in [
        "tauri.conf.json",
        "icons",
        "icons/icon.ico",
        "icons/icon.png",
        "icons/32x32.png",
        "icons/64x64.png",
        "icons/128x128.png",
        "icons/128x128@2x.png",
        "icons/icon.icns",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    tauri_build::build();

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
    {
        // MinGW's automatic exports can exhaust the PE export ordinal table.
        println!("cargo:rustc-link-arg-cdylib=-Wl,--exclude-all-symbols");
    }

    if cfg!(not(target_os = "windows"))
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
        && std::env::var("PROFILE").as_deref() == Ok("release")
    {
        // Cross release builds strip debug info, so imported CRT PDBs are unnecessary.
        println!("cargo:rustc-link-arg=/DEBUG:NONE");
    }
}
