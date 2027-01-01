#!/bin/bash
set -euo pipefail
cd -P "$(dirname "$0")/.."
# Avoid embedding the build user's directory in panic locations. Cargo uses
# unit separators in the encoded form, including for paths containing spaces.
sep=$'\x1f'
if [[ ! -v CARGO_ENCODED_RUSTFLAGS && -n "${RUSTFLAGS:-}" ]]; then
    CARGO_ENCODED_RUSTFLAGS=${RUSTFLAGS// /$sep}
fi
for mapping in "$HOME=/build/home" "${CARGO_HOME:-$HOME/.cargo}=/build/cargo" "$PWD=/build/airtrace"; do
    export CARGO_ENCODED_RUSTFLAGS="${CARGO_ENCODED_RUSTFLAGS:+$CARGO_ENCODED_RUSTFLAGS$sep}--remap-path-prefix=$mapping"
done
cargo test --locked --release
cargo build --locked --release
# Package directories must remain traversable even after a private foreground run.
umask 022
version=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
arch=$(dpkg --print-architecture)
name="airtrace-$version"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
out="$PWD/dist"
mkdir -p "$out" "$tmp/$name"
# Ship the public template and source files only. Do not copy local configs,
# browser profiles, diagnostic exports, Cargo credentials or build outputs.
files=(Cargo.lock Cargo.toml .cargo/config.toml .gitignore README.md LICENSE
       docs/{guide,boundary-recovery}.md airtrace.example.toml src/{activity,airtime,audio,decode,inventory,live,main,mqtt,radio,store,talkers,wideband,wifi}.rs
       src/decode/{bluetooth,packed}.rs src/decode/bluetooth/{fhs,paired}.rs src/talkers/{phase,supplement}.rs src/wifi/roaming.rs
       web/app.css web/app.js web/airtime.js web/demo.js web/index.html web/profile.js web/topology.js
       tests/{airtime,associations,audio,demo,monitor,profile,topology,unifi,wifi-links}.mjs tests/{integration,scan_cpu}.py
       packaging/{airtrace.conf,airtrace.service,build.sh,demo.py,postinst,postrm,prerm}
       firmware/{.gitignore,README.md,LICENSE-Apache-2.0,CMakeLists.txt}
       firmware/main/{CMakeLists.txt,Kconfig.projbuild,sdkconfig.rename}
       firmware/main/common/{burst_capture,burst_commands,burst_gain,burst_gain_min,burst_limits,burst_parse}.h
       firmware/main/common/{burst_gain_table,burst_gpio,burst_serial,burst_version,ring_capture,rx_recalibration,spectrum,spectrum_stats}.{c,h}
       firmware/main/common/{ring_io,ring_scalar,rx_bandwidth,rx_gain_force,rx_lo,rx_pll_cal,rx_tuning,spectrum_dc,spectrum_fft,spectrum_math}.h
       firmware/main/common/{rx_calibration_link.cmake,rx_calibration_state.c,rx_gain_verify.c}
       firmware/main/diagnostics/{dump,filter,ring}_probe.h
       firmware/main/poe/{classic,fft_worker,iq_queue,phase,phase_pair,poe,rotation,wideband,wifi_airtime,wifi_counts,worker}.h
       firmware/main/poe/{network,update,wifi_counts}.c
       firmware/main/targets/esp32s3/{linker.lf,receiver.c,s3_core1.S,s3_fft_rnd.S,s3_firdot.S,s3_unpack.S,sram_guard.ld}
       firmware/poe/{build.sh,defaults,dependencies.lock,init-key.sh,ota.py,partitions.csv,stream_check.py,test_stream_check.py,test_ota.py}
       firmware/poe/{bluetooth-pairs.md,fft-bench.md,fft_bench.py,scan_replay.py,test_fft_bench.py,test_scan_replay.py}
       firmware/poe/w5500_driver/{CMakeLists.txt,idf_component.yml}
       firmware/tests/{classic.c,fft_worker.c,phase_pair.c,poe_rotation.c,poe_transport.c,wifi_report.c,test_poe.py}
       firmware/tools/generate_version.py)
for file in "${files[@]}"; do
    [[ -f "$file" && "$(realpath -- "$file")" == "$PWD/$file" ]] || { echo "Expected regular file: $file" >&2; exit 1; }
done
cp --parents "${files[@]}" "$tmp/$name/"
# Check the allowlisted sources before publishing the archive. Keep all build
# outputs outside the tree that goes into the tarball.
target_dir=$(realpath -- "${CARGO_TARGET_DIR:-target}")
(
    cd "$tmp/$name"
    cargo check --locked --offline --release --target-dir "$target_dir"
)
tar --owner=0 --group=0 -C "$tmp" -czf "$out/$name-source.tar.gz" "$name"
bin="${CARGO_TARGET_DIR:-target}/release/airtrace"
install -Dm755 "$bin" "$tmp/deb/usr/bin/airtrace"
install -Dm644 LICENSE "$tmp/deb/usr/share/doc/airtrace/copyright"
ln -s copyright "$tmp/deb/usr/share/doc/airtrace/LICENSE"
install -Dm644 -t "$tmp/deb/usr/share/doc/airtrace/docs" docs/{guide,boundary-recovery}.md
install -Dm644 README.md "$tmp/deb/usr/share/doc/airtrace/README.md"
install -Dm644 packaging/airtrace.service "$tmp/deb/usr/lib/systemd/system/airtrace.service"
install -Dm644 packaging/airtrace.conf "$tmp/deb/usr/lib/sysusers.d/airtrace.conf"
install -Dm640 airtrace.example.toml "$tmp/deb/etc/airtrace/airtrace.toml"
mkdir -p "$tmp/deb/DEBIAN"
echo /etc/airtrace/airtrace.toml > "$tmp/deb/DEBIAN/conffiles"
install -m755 packaging/{postinst,prerm,postrm} "$tmp/deb/DEBIAN/"
cat >"$tmp/deb/DEBIAN/control" <<CONTROL
Package: airtrace
Version: $version
Architecture: $arch
Section: net
Priority: optional
Maintainer: Airtrace contributors <maintainers@example.invalid>
Depends: libc6 (>= 2.41), libgcc-s1, systemd, init-system-helpers
Description: Local 2.4 GHz sweep monitor for rtl_tcp receivers
 Records spectrum history, events and channel occupancy in SQLite.
 Includes a web dashboard and optional MQTT discovery for Home Assistant.
CONTROL
dpkg-deb --root-owner-group --build "$tmp/deb" "$out/airtrace_${version}_${arch}.deb"
(cd "$out"; sha256sum "airtrace_${version}_${arch}.deb" "$name-source.tar.gz" >SHA256SUMS)
