#!/usr/bin/env bash
# Build one VSIX per platform, each carrying only its own native binaries, and check each one.
#
# Usage: scripts/package-vsix.sh [target ...]
# Targets default to darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64 win32-arm64.
# The files go to dist/hed-lsp-<target>-<version>.vsix. Publishing them is a separate step:
# `vsce publish --packagePath dist/*.vsix`.
#
# Semantic search loads @huggingface/transformers, which imports sharp when it loads, and runs
# the model with onnxruntime-node. Both have native parts per platform:
# - onnxruntime-node ships the binaries of every platform (about 290 MB together); each package
#   keeps only its own. onnxruntime-node 1.30 has no darwin-x64 binary, so the darwin-x64 package
#   has none, and local semantic search is unavailable on Intel Macs. On darwin,
#   libonnxruntime.1.<minor>.<patch>.dylib is a copy of libonnxruntime.1.dylib, the name the
#   binding loads, so the copy is left out.
# - sharp needs @img/sharp-<target> and, except on Windows, @img/sharp-libvips-<target>. bun
#   installs only the host's, so the others are fetched with `bun install --os --cpu` at the
#   versions sharp pins, placed in server/node_modules/@img for the build, and removed after it.
#
# Each package is then unpacked and checked: every runtime package must be present, and for the
# host's own target transformers, sharp, and onnxruntime-node are imported from the unpacked copy.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=$(pwd)

if [ "$#" -gt 0 ]; then
	targets=("$@")
else
	targets=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64 win32-arm64)
fi

version=$(node -p "require('./package.json').version")
host=$(node -p "process.platform + '-' + process.arch")
modules=server/node_modules
bin_dir=$modules/onnxruntime-node/bin/napi-v6
for required in "$bin_dir" "$modules/sharp/package.json" "$modules/@huggingface/transformers/package.json"; do
	if [ ! -e "$required" ]; then
		echo "missing $required; run bun install first" >&2
		exit 1
	fi
done

work=$(mktemp -d)
added=()
cleanup() {
	for dir in "${added[@]+"${added[@]}"}"; do
		rm -rf "$dir"
	done
	rm -rf "$work"
}
trap cleanup EXIT

# The @img packages sharp pins for a target, as name@version: the binding, and libvips where it
# is a separate package.
sharp_packages() {
	node -e '
		const deps = require("./server/node_modules/sharp/package.json").optionalDependencies;
		for (const name of [`@img/sharp-${process.argv[1]}`, `@img/sharp-libvips-${process.argv[1]}`]) {
			if (deps[name]) console.log(`${name}@${deps[name]}`);
		}
	' "$1"
}

# Make sure server/node_modules has the @img packages of a target, fetching those it lacks.
ensure_sharp() {
	local target=$1 platform=$2 arch=$3 spec name missing=()
	while read -r spec; do
		name=${spec%@*}
		if [ ! -d "$modules/$name" ]; then
			missing+=("$spec")
		fi
	done < <(sharp_packages "$target")
	if [ "${#missing[@]}" -eq 0 ]; then
		return
	fi
	local fetch="$work/fetch-$target"
	mkdir -p "$fetch"
	node -e '
		const deps = {};
		for (const spec of process.argv.slice(1)) {
			const at = spec.lastIndexOf("@");
			deps[spec.slice(0, at)] = spec.slice(at + 1);
		}
		console.log(JSON.stringify({ name: "fetch", private: true, dependencies: deps }));
	' "${missing[@]}" >"$fetch/package.json"
	(cd "$fetch" && bun install --os="$platform" --cpu="$arch" --ignore-scripts --no-save >/dev/null)
	for spec in "${missing[@]}"; do
		name=${spec%@*}
		if [ ! -f "$fetch/node_modules/$name/package.json" ]; then
			echo "could not fetch $spec for $target" >&2
			exit 1
		fi
		cp -R "$fetch/node_modules/$name" "$modules/$name"
		added+=("$repo/$modules/$name")
	done
}

# Check one package: unpacked, it has every runtime package and only its own native ones, and on
# the host's own target transformers, sharp, and onnxruntime-node import from it.
check_vsix() {
	local vsix=$1 target=$2 platform=$3 arch=$4
	local root="$work/check-$target"
	rm -rf "$root"
	mkdir -p "$root"
	unzip -q "$vsix" -d "$root"
	local mods="$root/extension/server/node_modules" spec file
	local expect=(
		extension/server/out/server.js
		extension/server/out/embeddingWorker.js
		extension/client/out/extension.js
		extension/server/node_modules/@huggingface/transformers/dist/transformers.node.mjs
		extension/server/node_modules/@huggingface/jinja/package.json
		extension/server/node_modules/@huggingface/tokenizers/package.json
		extension/server/node_modules/onnxruntime-common/package.json
		extension/server/node_modules/onnxruntime-node/dist/index.js
		extension/server/node_modules/sharp/package.json
		extension/server/node_modules/detect-libc/package.json
		extension/server/node_modules/semver/package.json
		extension/server/node_modules/@img/colour/package.json
	)
	while read -r spec; do
		expect+=("extension/server/node_modules/${spec%@*}/package.json")
	done < <(sharp_packages "$target")
	if [ "$target" != darwin-x64 ]; then
		expect+=("extension/server/node_modules/onnxruntime-node/bin/napi-v6/$platform/$arch/onnxruntime_binding.node")
	fi
	for file in "${expect[@]}"; do
		if [ ! -e "$root/$file" ]; then
			echo "$vsix: missing $file" >&2
			exit 1
		fi
	done
	if ! ls "$mods/@img/sharp-$target/lib/"*.node >/dev/null 2>&1; then
		echo "$vsix: no sharp binding in @img/sharp-$target/lib" >&2
		exit 1
	fi
	local foreign
	foreign=$(
		cd "$mods"
		ls -d @img/sharp-* 2>/dev/null | grep -v -x -e "@img/sharp-$target" -e "@img/sharp-libvips-$target" || true
		if [ -d onnxruntime-node/bin/napi-v6 ]; then
			(cd onnxruntime-node/bin/napi-v6 && ls -d */* | grep -v -x "$platform/$arch") || true
		fi
	)
	if [ -n "$foreign" ]; then
		echo "$vsix: carries native packages of another platform: $foreign" >&2
		exit 1
	fi
	if unzip -l "$vsix" | grep -q '/\.cache/'; then
		echo "$vsix: carries a model cache" >&2
		exit 1
	fi
	if [ "$target" = "$host" ]; then
		# Resolved from the unpacked copy; nothing above it has a node_modules directory.
		(cd "$root/extension/server" && node --input-type=module -e '
			const { createRequire } = await import("node:module");
			const require = createRequire(`${process.cwd()}/out/server.js`);
			const transformers = await import(require.resolve("@huggingface/transformers"));
			if (typeof transformers.pipeline !== "function") throw new Error("transformers has no pipeline");
			const sharp = require("sharp");
			const ort = require("onnxruntime-node");
			if (typeof ort.InferenceSession !== "function") throw new Error("onnxruntime-node has no InferenceSession");
			console.log(`imports: transformers ${transformers.env.version}, sharp ${sharp.versions.sharp}, onnxruntime-node ${require("onnxruntime-node/package.json").version}`);
		') || {
			echo "$vsix: the runtime packages do not import" >&2
			exit 1
		}
		echo "$vsix: checked; imports run on $host"
	else
		echo "$vsix: checked; files present (imports run only for the host, $host)"
	fi
}

bun run vscode:prepublish
mkdir -p dist

ignore_file="$work/vscodeignore"
for target in "${targets[@]}"; do
	platform=${target%-*}
	arch=${target#*-}
	ensure_sharp "$target" "$platform" "$arch"
	# vsce applies every negation after every exclusion, so the base file's negations of all of
	# onnxruntime-node and all of @img are replaced by negations of what this target needs.
	grep -v -x -F -e '!server/node_modules/onnxruntime-node/**' -e '!server/node_modules/@img/**' .vscodeignore >"$ignore_file"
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
		echo '!server/node_modules/@img/colour/**'
		while read -r spec; do
			echo "!$modules/${spec%@*}/**"
		done < <(sharp_packages "$target")
	} >>"$ignore_file"
	out="dist/hed-lsp-$target-$version.vsix"
	bunx --package @vscode/vsce@4.1.1 vsce package --no-dependencies --target "$target" --ignoreFile "$ignore_file" --out "$out"
	check_vsix "$out" "$target" "$platform" "$arch"
done

ls -l dist/hed-lsp-*-"$version".vsix
