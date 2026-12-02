# Third-party notices

VRCLibMan does not bundle third-party word lists. Versions up to v0.6.3 bundled two lists for the removed Apple on-device classifier: `Sexual.txt` from [inappropriate-words-ja](https://github.com/MosasoM/inappropriate-words-ja) (MIT License, Copyright (c) 2020 K Hashimoto) and `en` from [List of Dirty, Naughty, Obscene, and Otherwise Bad Words](https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words) (CC-BY-4.0). Those versions keep the notices they shipped with.

The bundled avatar catalog has its own source and terms in [mochifitter-profiles.SOURCE.md](src-tauri/knowledge/mochifitter-profiles.SOURCE.md).

The off-by-default 「プロジェクト同期」 section is built on the sync engine [vcc-git-sync](https://github.com/KeisXR/vcc-git-sync) (MPL-2.0, the same licence as VRCLibMan). It brings these Rust crates into the app, each under its own licence (some are used on one platform only):

- [ureq](https://github.com/algesten/ureq) 2.12.1 (MIT OR Apache-2.0): HTTPS requests to the sync server.
- [rustls](https://github.com/rustls/rustls) 0.23.47 (Apache-2.0 OR ISC OR MIT), [rustls-webpki](https://github.com/rustls/webpki) 0.103.17 (ISC), [ring](https://github.com/briansmith/ring) 0.17.14 (Apache-2.0 AND ISC), [untrusted](https://github.com/briansmith/untrusted) 0.9.0 (ISC), [subtle](https://github.com/dalek-cryptography/subtle) 2.6.1 (BSD-3-Clause): TLS for those requests.
- [webpki-roots](https://github.com/rustls/webpki-roots) 1.0.12 and 0.26.11 (CDLA-Permissive-2.0): the Mozilla root certificate list used by rustls.
- [notify](https://github.com/notify-rs/notify) 6.1.1 (CC0-1.0), with [mio](https://github.com/tokio-rs/mio) 0.8.11 (MIT), [inotify](https://github.com/hannobraun/inotify) 0.9.6 and [inotify-sys](https://github.com/hannobraun/inotify-sys) 0.1.8 (ISC, Linux), [fsevent-sys](https://github.com/octplane/fsevent-rust) 4.1.0 (MIT, macOS), [kqueue](https://gitlab.com/rust-kqueue/rust-kqueue) 1.2.1 and [kqueue-sys](https://gitlab.com/rust-kqueue/rust-kqueue-sys) 1.1.2 (MIT, BSD and macOS): watching project folders.
- [fd-lock](https://github.com/yoshuawuyts/fd-lock) 4.0.4 (MIT OR Apache-2.0): file locks.
- [windows-sys](https://github.com/microsoft/windows-rs) 0.48.0, 0.52.0 and 0.59.0 and windows-targets 0.48.5 and 0.52.6 with their per-target import libraries (MIT OR Apache-2.0, Windows): older versions that these crates ask for, next to the newer ones VRCLibMan already uses.
