const { types } = require("node:util");

// Structured clone handles normal workflow data and Blob, but does not retain
// the prototypes or metadata of these Node/web types. An identity-keyed side
// table avoids reserving property names in user data.
function encode(value) {
  const special = new Map();
  const root = mapValues(value, (item) => {
    let entry;
    if (Buffer.isBuffer(item)) entry = ["buffer", new Uint8Array(item)];
    else if (item instanceof File)
      entry = ["file", item, item.name, item.lastModified];
    else if (item instanceof FormData)
      entry = ["form", encode([...item.entries()])];
    else if (item instanceof URL) entry = ["url", item.href];
    if (!entry) return item;
    const marker = {};
    special.set(marker, entry);
    return marker;
  });
  return { root, special };
}

function decode({ root, special }) {
  return mapValues(root, (item) => {
    const entry = special.get(item);
    if (!entry) return item;
    const [type, value, name, lastModified] = entry;
    switch (type) {
      case "buffer":
        return Buffer.from(value);
      case "file":
        return new File([value], name, { type: value.type, lastModified });
      case "form": {
        const form = new FormData();
        for (const [key, field] of decode(value)) form.append(key, field);
        return form;
      }
      case "url":
        return new URL(value);
    }
  });
}

function mapValues(root, replace) {
  const seen = new WeakMap();
  function visit(value) {
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    const replacement = replace(value);
    if (replacement !== value) {
      seen.set(value, replacement);
      return replacement;
    }
    if (types.isMap(value)) {
      const map = new Map();
      seen.set(value, map);
      for (const [key, item] of value) map.set(visit(key), visit(item));
      return map;
    }
    if (types.isSet(value)) {
      const set = new Set();
      seen.set(value, set);
      for (const item of value) set.add(visit(item));
      return set;
    }
    const array = Array.isArray(value);
    if (!array && Object.prototype.toString.call(value) !== "[object Object]")
      return value;
    const copy = array ? new Array(value.length) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value))
      Object.defineProperty(copy, key, {
        value: visit(value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return copy;
  }
  return visit(root);
}

module.exports = { encode, decode };
