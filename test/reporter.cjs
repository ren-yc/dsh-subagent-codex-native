'use strict';
// Keep the suite output concise without losing child diagnostics on failure.
const { Transform } = require('node:stream');
module.exports = new Transform({
  writableObjectMode: true,
  transform(event, encoding, callback) {
    if (event.type === 'test:fail') { this.push('FAIL ' + event.data.name + '\n' + String(event.data.details?.error?.cause?.stack || event.data.details?.error?.stack || event.data.details?.error || '') + '\n'); }
    if (event.type === 'test:diagnostic' && (event.data.nesting === 0
      || event.data.message.startsWith('process identity probe: '))) this.push(event.data.message + '\n');
    callback();
  },
});
