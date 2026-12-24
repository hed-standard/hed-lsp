#!/usr/bin/env node
/**
 * Start the HED language server for any Language Server Protocol client, such as `npx -y hed-lsp-server`.
 * The server talks over stdio unless a transport flag is given: `createConnection` throws without one.
 */
const transports = ['--stdio', '--node-ipc', '--socket', '--pipe'];
const args = process.argv.slice(2);
if (!args.some((arg) => transports.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
	process.argv.push('--stdio');
}
require('../out/server.js');
