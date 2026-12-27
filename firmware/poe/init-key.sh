#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p keys
exec 9<keys
flock -x 9
if (( $# > 1 )) || [[ $# == 1 && $1 != --existing ]]; then
    echo 'Usage: bash poe/init-key.sh [--existing]' >&2
    exit 1
fi

private=keys/update.pem
public=keys/update.der
tmp=$(mktemp -d keys/.init.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
if [[ ! -s $private ]]; then
    # An existing public key may belong to a deployed board. Never rotate
    # its signing key, or create one implicitly as part of a build.
    if [[ ${1:-} == --existing || -e $public || -L $public || -L $private ]]; then
        echo 'Missing or empty keys/update.pem. Restore the original key. For a new deployment, run bash poe/init-key.sh in a fresh checkout.' >&2
        exit 1
    fi
    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 >"$tmp/private"
    openssl rsa -in "$tmp/private" -RSAPublicKey_out -outform DER -out "$tmp/public"
    # Recover a zero-byte placeholder left by older versions. Never
    # overwrite a private key if another writer created one meanwhile.
    if [[ -f $private && ! -s $private ]]; then
        rm -- "$private"
    fi
    ln -T "$tmp/private" "$private"
else
    openssl rsa -in "$private" -RSAPublicKey_out -outform DER -out "$tmp/public"
fi
mv -T "$tmp/public" "$public"
