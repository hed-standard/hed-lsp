#!/usr/bin/env bash
# Build one VSIX per platform, each carrying only its own ONNX Runtime binaries.
#
# Usage: scripts/package-vsix.sh [target ...]
# Targets default to darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64 win32-arm64.
# The files go to dist/hed-lsp-<target>-<version>.vsix. Publishing them is a separate step:
# `vsce publish --packagePath dist/*.vsix`.
#
# onnxruntime-node ships the binaries of every platform (about 290 MB together), and the
# embedding model needs only the one it runs on. It has no darwin-x64 binary, so that package
# has none, and local semantic search is unavailable there; validation and completion work.
# On darwin, libonnxruntime.1.<minor>.<patch>.dylib is a copy of libonnxruntime.1.dylib, the
# name the binding loads, so the copy is left out.
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$#" -gt 0 ]; then
	targets=("$@")
else
	targets=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64 win32-arm64)
fi

version=$(node -p "require('./package.json').version")
bin_dir=server/node_modules/onnxruntime-node/bin/napi-v6
if [ ! -d "$bin_dir" ]; then
	echo "missing $bin_dir; run bun install first" >&2
	exit 1
fi

bun run vscode:prepublish
mkdir -p dist

ignore_file=$(mktemp)
trap 'rm -f "$ignore_file"' EXIT

for target in "${targets[@]}"; do
	platform=${target%-*}
	arch=${target#*-}
	# vsce applies every negation after every exclusion, so the base file's negation of all of
	# onnxruntime-node is replaced by negations of what this target needs.
	grep -v -x -F '!server/node_modules/onnxruntime-node/**' .vscodeignore >"$ignore_file"
	{
		echo ''
		echo "# Added by scripts/package-vsix.sh for $target"
		echo '!server/node_modules/onnxruntime-node/*'
		echo '!server/node_modules/onnxruntime-node/dist/**'
		echo '!server/node_modules/onnxruntime-node/lib/**'
		if [ "$platform" = darwin ]; then
			echo "!$bin_dir/$platform/$arch/onnxruntime_binding.node"
			echo "!$bin_dir/$platform/$arch/libonnxruntime.1.dylib"
		else
			echo "!$bin_dir/$platform/$arch/**"
		fi
	} >>"$ignore_file"
	out="dist/hed-lsp-$target-$version.vsix"
	bunx --package @vscode/vsce vsce package --no-dependencies --target "$target" --ignoreFile "$ignore_file" --out "$out"
done

ls -l dist/hed-lsp-*-"$version".vsix
