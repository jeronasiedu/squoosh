#!/bin/bash

set -e

rm -rf pkg,{-parallel}
export CFLAGS="${CFLAGS} -DUNALIGNED_ACCESS_IS_FAST=1"
wasm-pack build -t web
RUSTFLAGS='-C target-feature=+atomics,+bulk-memory' wasm-pack build -t web -d pkg-parallel . -- -Z build-std=panic_abort,std --features=parallel
rm pkg{,-parallel}/.gitignore
# Give the threaded build a distinct wasm name. Two assets with the same name
# get mixed up by Rollup's watch-mode cache (the MT glue loaded the ST wasm).
mv pkg-parallel/squoosh_oxipng_bg.wasm pkg-parallel/squoosh_oxipng_mt_bg.wasm
sed -i.bak "s/squoosh_oxipng_bg.wasm'/squoosh_oxipng_mt_bg.wasm'/" pkg-parallel/squoosh_oxipng.js
rm pkg-parallel/squoosh_oxipng.js.bak
