// Author: Airtl yu
// Contact: yuairtl@outlook.com
// The extension host never loads any .node binary itself; all native calls
// execute in airtl-daemon(.exe) over multiplexed NamedPipe/UDS IPC.
'use strict';

module.exports = require('./isolated').create({
  defer: true,
  metadata: require('./manifest.json'),
});
