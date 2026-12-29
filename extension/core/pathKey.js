"use strict";const path=require("path");function pathKey(t){const e=path.resolve(t).replace(/\\/g,"/");return process.platform==="win32"?e.toLowerCase():e}module.exports={pathKey};
