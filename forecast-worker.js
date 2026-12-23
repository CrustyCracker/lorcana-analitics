'use strict';
// Symulacje cutu w tle, żeby strona się nie zacinała.
importScripts('forecast.js' + self.location.search);
self.onmessage = (ev) => {
    const { id, fn, args } = ev.data;
    let out = null;
    let err = '';
    try { out = self.LorcanaForecast[fn](...args); } catch (e) { err = String((e && e.message) || e); }
    self.postMessage({ id, out, err });
};
