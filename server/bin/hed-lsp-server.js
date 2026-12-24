#!/usr/bin/env node
/**
 * Start the HED language server for any Language Server Protocol client.
 * The server talks over stdio unless a transport flag is given: `createConnection` throws without one.
 */
const isTransport = (arg) =>
	['--stdio', '--node-ipc', '--socket', '--pipe'].includes(arg) || /^--(socket|pipe)=/.test(arg);
if (!process.argv.slice(2).some(isTransport)) {
	process.argv.push('--stdio');
}
require('../out/server.js');
