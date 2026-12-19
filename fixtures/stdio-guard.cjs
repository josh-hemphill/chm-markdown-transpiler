// Loaded in the server process for integration tests only.
const net = require("node:net");
net.Socket.prototype.connect = function () {
  process.exit(91);
};
require("node:dgram").createSocket = () => process.exit(93);
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function (message, ...args) {
  if (Buffer.byteLength(message) > 65536 || JSON.parse(String(message)).jsonrpc !== "2.0")
    process.exit(92);
  return write(message, ...args);
};
if (process.env.CHM_TEST_PREPARED) {
  require("node:module").registerHooks({
    resolve(specifier, context, next) {
      if (["@chm-md/core", "@chm-md/corpus", "remark-parse", "remark-gfm", "unified"].includes(specifier))
        process.exit(94);
      return next(specifier, context);
    },
  });
}
