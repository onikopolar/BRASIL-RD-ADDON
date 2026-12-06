"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.protegerUrl = protegerUrl;
function protegerUrl(url) {
    return url.replace(/&/g, '&amp;').replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
;
