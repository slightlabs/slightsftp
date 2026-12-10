'use strict';

const fs = require('fs');

/** Move a file, also to another disk (where a rename is refused): copy, then delete. */
module.exports = function mv(source, dest, options, callback) {
  const done = typeof options === 'function' ? options : callback;
  fs.rename(source, dest, (err) => {
    if (!err || err.code !== 'EXDEV') return done(err);
    fs.copyFile(source, dest, (copyErr) => (copyErr ? done(copyErr) : fs.unlink(source, done)));
  });
};
