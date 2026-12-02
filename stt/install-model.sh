#!/bin/sh
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
destination=${1:-/opt/saldo/models/gigaam-v4-ctc-int8}
source=${2:-github}
revision=b383b237364db47ff2e0682cde51be5396c97b7b
release=gigaam-v4-ctc-int8-b383b237
archive=$release.tar.gz
upstream="https://huggingface.co/ai-babai/gigaam-v4-onnx/resolve/$revision"

case "$source" in
  upstream|github) ;;
  *) echo "Use github or upstream as the second argument." >&2; exit 2 ;;
esac

verify() {
  (cd "$1" && sha256sum -c "$here/model.sha256")
}

if [ -e "$destination" ]; then
  if verify "$destination"; then
    printf 'Using verified model at %s\n' "$destination"
    exit 0
  fi
  printf 'Existing model at %s failed verification; leaving it untouched.\n' "$destination" >&2
  exit 1
fi

parent=$(dirname -- "$destination")
mkdir -p "$parent"
stage=$(mktemp -d "$parent/.gigaam-install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$stage/model"

if [ "$source" = github ]; then
  gh release download "$release" --repo zarsich/hackaton-vadarod \
    --pattern "$archive" --dir "$stage"
  tar --no-same-owner --no-same-permissions -xzf "$stage/$archive" -C "$stage/model" \
    model.int8.onnx preprocessor.onnx tokens.txt LICENSE LICENSE-APACHE-2.0 NOTICE
else
  for file in model.int8.onnx preprocessor.onnx tokens.txt LICENSE; do
    curl --fail --location --silent --show-error --retry 2 "$upstream/ctc-e2e/$file" -o "$stage/model/$file"
  done
  for file in LICENSE-APACHE-2.0 NOTICE; do
    curl --fail --location --silent --show-error --retry 2 "$upstream/$file" -o "$stage/model/$file"
  done
fi

verify "$stage/model"
chmod 755 "$stage/model"
chmod 644 "$stage/model/"*
mv -T -- "$stage/model" "$destination"
printf 'Installed verified model at %s\n' "$destination"
