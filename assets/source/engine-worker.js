/*
 * Runs Mozilla's Bergamot translation engine (bergamot-translator.wasm, MPL-2.0) on the phone.
 * Nothing is logged or sent.
 *
 * Model setup follows Firefox's translations-engine.worker.js, so this file is under the same licence:
 * https://github.com/mozilla-firefox/firefox/blob/main/toolkit/components/translations/content/translations-engine.worker.js
 *
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of
 * the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
'use strict';
importScripts('bergamot-translator.js');

var ALIGN = { model: 256, lex: 64, vocab: 64, srcvocab: 64, trgvocab: 64 };
var bergamot = null;
var service = null;
var initPromise = null;   // one engine load at a time
var models = {};          // key -> TranslationModel that is loaded and not yet freed
var modelOrder = [];      // their keys, least recently used first
var MAX_MODELS = 2;       // one direct pair or one pivot pair (each model is tens of MB)
var running = Promise.resolve(); // one batch at a time, so no batch can free another's models

function config(modelName) {
  var c = {
    'beam-size': '1', normalize: '1.0', 'word-penalty': '0', 'max-length-break': '128',
    'mini-batch-words': '1024', workspace: '128', 'max-length-factor': '2.0',
    'skip-cost': 'true', 'cpu-threads': '0', quiet: 'true', 'quiet-translation': 'true',
    'gemm-precision': /intgemm8\.bin$/.test(modelName) ? 'int8shiftAll' : 'int8shiftAlphaAll',
    alignment: 'soft'
  };
  var indent = '            ';
  var out = '\n';
  for (var k in c) out += indent + k + ': ' + c[k] + '\n';
  return out + indent;
}

function init() {
  if (initPromise) return initPromise;
  initPromise = fetch('bergamot-translator.wasm')
    .then(function (r) { if (!r.ok) throw new Error('wasm'); return r.arrayBuffer(); })
    .then(function (wasmBinary) {
      return new Promise(function (resolve, reject) {
        var b = loadBergamot({
          INITIAL_MEMORY: 41943040,
          print: function () {},
          printErr: function () {},
          onAbort: function () { reject(new Error('abort')); },
          onRuntimeInitialized: function () {
            Promise.resolve().then(function () {
              bergamot = b;
              service = new b.BlockingService({ cacheSize: 0 });
              resolve();
            });
          },
          wasmBinary: wasmBinary
        });
      });
    })
    .catch(function (e) { initPromise = null; throw e; });
  return initPromise;
}

function free(thing) {
  try { if (thing) thing.delete(); } catch (x) { /* already gone */ }
}

// Marks [key] as used last.
function touch(key) {
  var i = modelOrder.indexOf(key);
  if (i >= 0) modelOrder.splice(i, 1);
  modelOrder.push(key);
}

// Frees the least recently used models, except the ones in [keep], until those fit as well. Called
// before loading: WebAssembly memory never shrinks, so old and new must not be there together.
function makeRoomFor(keep) {
  var others = modelOrder.filter(function (key) { return keep.indexOf(key) < 0; });
  while (others.length && others.length + keep.length > MAX_MODELS) {
    var key = others.shift();
    modelOrder.splice(modelOrder.indexOf(key), 1);
    free(models[key]);
    delete models[key];
  }
}

// Reads all files of a pack before any of the engine's memory is used.
function readPack(spec) {
  return Promise.all(spec.files.map(function (f) {
    return fetch('/packs/' + spec.key + '/' + f.name)
      .then(function (r) { if (!r.ok) throw new Error('pack'); return r.arrayBuffer(); })
      .then(function (buf) { return { type: f.type, name: f.name, bytes: new Uint8Array(buf) }; });
  }));
}

function makeModel(spec, files) {
  var buffers = [];
  var vocabs = null;
  try {
    var byType = {};
    files.forEach(function (f) {
      var mem = new bergamot.AlignedMemory(f.bytes.byteLength, ALIGN[f.type]);
      buffers.push(mem);
      mem.getByteArrayView().set(f.bytes);
      byType[f.type] = { name: f.name, mem: mem };
    });
    vocabs = new bergamot.AlignedMemoryList();
    if (byType.vocab) vocabs.push_back(byType.vocab.mem);
    else { vocabs.push_back(byType.srcvocab.mem); vocabs.push_back(byType.trgvocab.mem); }
    return new bergamot.TranslationModel(
      spec.from, spec.to, config(byType.model.name), byType.model.mem,
      byType.lex ? byType.lex.mem : null, vocabs, null);
  } finally {
    // A model takes the contents over and leaves these empty; without a model they are still full.
    free(vocabs);
    buffers.forEach(free);
  }
}

// One pack after the other, so only one is in memory twice while it is copied.
function loadModel(spec) {
  if (models[spec.key]) { touch(spec.key); return Promise.resolve(); }
  return readPack(spec).then(function (files) {
    models[spec.key] = makeModel(spec, files);
    touch(spec.key);
  });
}

function clean(text) {
  var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return { before: m[1], body: m[2].replace(/\u00ad/g, ''), after: m[3] };
}

function translateBatch(msg) {
  return init()
    .then(function () {
      makeRoomFor(msg.packs.map(function (p) { return p.key; }));
      return msg.packs.reduce(function (before, spec) {
        return before.then(function () { return loadModel(spec); });
      }, Promise.resolve());
    })
    .then(function () {
      var loaded = msg.packs.map(function (p) { return models[p.key]; });
      var cleaned = [];
      var messages = null;
      var options = null;
      var responses = null;
      try {
        messages = new bergamot.VectorString();
        options = new bergamot.VectorResponseOptions();
        msg.items.forEach(function (it) {
          var c = clean(it.t);
          cleaned.push(c);
          messages.push_back(c.body || ' ');
          options.push_back({ qualityScores: false, alignment: true, html: !!it.h });
        });
        responses = loaded.length === 1
          ? service.translate(loaded[0], messages, options)
          : service.translateViaPivoting(loaded[0], loaded[1], messages, options);
        var out = [];
        for (var i = 0; i < msg.items.length; i++) {
          var resp = responses.get(i); // a native handle: free it after reading
          var text;
          try { text = resp.getTranslatedText(); } finally { free(resp); }
          out.push({ i: msg.items[i].i, r: msg.items[i].h ? cleaned[i].before + text + cleaned[i].after : text });
        }
        return out;
      } finally {
        free(messages);
        free(options);
        free(responses);
      }
    });
}

self.onmessage = function (e) {
  var msg = e.data;
  if (msg.op === 'translate') {
    // Never rejects: both outcomes are answered here.
    running = running.then(function () { return translateBatch(msg); }).then(
      function (results) { self.postMessage({ op: 'translated', id: msg.id, results: results }); },
      function (e) {
        // After a WebAssembly trap or abort (such as out of memory) the engine can't run again.
        var dead = e instanceof WebAssembly.RuntimeError;
        self.postMessage(dead ? { op: 'fatal', error: 'engine' } : { op: 'failed', id: msg.id });
      }
    );
  }
};
