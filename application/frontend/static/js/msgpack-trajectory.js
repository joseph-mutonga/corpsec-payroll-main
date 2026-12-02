/**
 * Trajectory Compression (Stationary Collapse + 10m Douglas-Peucker),
 * 6-Decimal Delta Encoding, and RFC-Compliant MessagePack Binary Codec.
 *
 * Designed for zero-dependency browser UI + Service Worker execution.
 */
(function (rootScope) {
  'use strict';

  var EARTH_RADIUS_M = 6371000;
  var SOURCE_TO_CODE = {
    AUTO_30MIN: 0,
    CLOCK_IN: 1,
    CLOCK_OUT: 2,
    GAP_BACKFILL: 3,
    STATIONARY: 4,
    AUTO_2MIN: 5,
    EVENT_GEOFENCE: 6,
    EVENT_MOTION: 7,
    native: 8,
    pwa: 9,
  };
  var CODE_TO_SOURCE = ['AUTO_30MIN', 'CLOCK_IN', 'CLOCK_OUT', 'GAP_BACKFILL', 'STATIONARY', 'AUTO_2MIN', 'EVENT_GEOFENCE', 'EVENT_MOTION', 'native', 'pwa'];

  function roundCoord6(val) {
    var num = Number(val);
    if (!Number.isFinite(num)) return 0;
    return Math.round(num * 1000000) / 1000000;
  }

  function toMicroDeg(val) {
    var num = Number(val);
    return Number.isFinite(num) ? Math.round(num * 1000000) : 0;
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad;
    var dLng = (lng2 - lng1) * toRad;
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function perpendicularDistanceMeters(point, segStart, segEnd) {
    var pLat = Number(point.lat !== undefined ? point.lat : point.latitude);
    var pLng = Number(point.lng !== undefined ? point.lng : point.longitude);
    var aLat = Number(segStart.lat !== undefined ? segStart.lat : segStart.latitude);
    var aLng = Number(segStart.lng !== undefined ? segStart.lng : segStart.longitude);
    var bLat = Number(segEnd.lat !== undefined ? segEnd.lat : segEnd.latitude);
    var bLng = Number(segEnd.lng !== undefined ? segEnd.lng : segEnd.longitude);

    if (aLat === bLat && aLng === bLng) {
      return haversineMeters(pLat, pLng, aLat, aLng);
    }

    var toRad = Math.PI / 180;
    var refLatRad = ((aLat + bLat) / 2) * toRad;
    var mPerDegLat = EARTH_RADIUS_M * toRad;
    var mPerDegLng = EARTH_RADIUS_M * Math.cos(refLatRad) * toRad;

    var px = (pLng - aLng) * mPerDegLng;
    var py = (pLat - aLat) * mPerDegLat;
    var bx = (bLng - aLng) * mPerDegLng;
    var by = (bLat - aLat) * mPerDegLat;

    var segLenSq = bx * bx + by * by;
    if (segLenSq <= 1e-12) {
      return Math.sqrt(px * px + py * py);
    }
    var t = Math.max(0, Math.min(1, (px * bx + py * by) / segLenSq));
    var projX = t * bx;
    var projY = t * by;
    var dx = px - projX;
    var dy = py - projY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  /**
   * Douglas-Peucker path simplification returning indices to keep.
   */
  function douglasPeuckerIndices(points, toleranceMeters) {
    var eps = Number.isFinite(toleranceMeters) ? toleranceMeters : 10;
    if (!points || points.length <= 2) {
      return points ? points.map(function (_, idx) { return idx; }) : [];
    }

    var keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;

    var stack = [[0, points.length - 1]];
    while (stack.length > 0) {
      var range = stack.pop();
      var start = range[0];
      var end = range[1];
      if (end - start <= 1) continue;

      var maxDist = -1;
      var maxIdx = -1;
      for (var i = start + 1; i < end; i++) {
        var d = perpendicularDistanceMeters(points[i], points[start], points[end]);
        if (d > maxDist) {
          maxDist = d;
          maxIdx = i;
        }
      }
      if (maxDist > eps && maxIdx !== -1) {
        keep[maxIdx] = 1;
        stack.push([start, maxIdx]);
        stack.push([maxIdx, end]);
      }
    }

    var indices = [];
    for (var j = 0; j < points.length; j++) {
      if (keep[j]) indices.push(j);
    }
    return indices;
  }

  /**
   * Step 1: Collapse consecutive stationary runs (within toleranceMeters=10m) into
   * single "stationary from X to Y" records.
   * Step 2: Apply Douglas-Peucker (10m) on non-stationary runs, tracking all coveredIds
   * so all buffered IDB records are safely marked synced on 2xx.
   */
  function compressTrajectoryWithStationary(records, toleranceMeters) {
    var eps = Number.isFinite(toleranceMeters) ? toleranceMeters : 10;
    if (!Array.isArray(records) || records.length === 0) return [];

    // 1. Collapse stationary runs
    var stage1 = [];
    var i = 0;
    while (i < records.length) {
      var anchor = records[i];
      var aLat = roundCoord6(anchor.lat !== undefined ? anchor.lat : anchor.latitude);
      var aLng = roundCoord6(anchor.lng !== undefined ? anchor.lng : anchor.longitude);
      var runEnd = i;

      // Never collapse explicit CLOCK_IN / CLOCK_OUT / EVENT_* / GAP_BACKFILL markers into unrelated stationary blocks
      var anchorSrc = String(anchor.source || 'AUTO_30MIN');
      var anchorIsFixedEvent = Boolean(anchor.eventType) || anchorSrc === 'CLOCK_IN' || anchorSrc === 'CLOCK_OUT' || anchorSrc === 'EVENT_GEOFENCE' || anchorSrc === 'EVENT_MOTION' || anchor.isGap;

      if (!anchorIsFixedEvent) {
        while (runEnd + 1 < records.length) {
          var cand = records[runEnd + 1];
          var candSrc = String(cand.source || 'AUTO_30MIN');
          if (cand.eventType || candSrc === 'CLOCK_IN' || candSrc === 'CLOCK_OUT' || candSrc === 'EVENT_GEOFENCE' || candSrc === 'EVENT_MOTION' || cand.isGap) break;
          var cLat = roundCoord6(cand.lat !== undefined ? cand.lat : cand.latitude);
          var cLng = roundCoord6(cand.lng !== undefined ? cand.lng : cand.longitude);
          if (haversineMeters(aLat, aLng, cLat, cLng) <= eps) {
            runEnd += 1;
          } else {
            break;
          }
        }
      }

      if (runEnd > i) {
        var lastRec = records[runEnd];
        var covered = [];
        for (var k = i; k <= runEnd; k++) {
          if (records[k].id !== undefined && records[k].id !== null) covered.push(records[k].id);
        }
        var startTs = String(anchor.capturedAt || anchor.recorded_at || '');
        var endTs = String(lastRec.capturedAt || lastRec.recorded_at || startTs);
        stage1.push(Object.assign({}, anchor, {
          lat: aLat,
          lng: aLng,
          source: 'STATIONARY',
          isStationary: true,
          stationaryFrom: startTs,
          stationaryTo: endTs,
          stationaryNote: 'Stationary from ' + startTs + ' to ' + endTs,
          stationaryCount: runEnd - i + 1,
          coveredIds: covered,
        }));
        i = runEnd + 1;
      } else {
        var singleCovered = (anchor.id !== undefined && anchor.id !== null) ? [anchor.id] : [];
        stage1.push(Object.assign({}, anchor, {
          lat: aLat,
          lng: aLng,
          isStationary: false,
          coveredIds: singleCovered,
        }));
        i += 1;
      }
    }

    if (stage1.length <= 2) return stage1;

    // 2. Apply Douglas-Peucker across stage1 trajectory
    var keptIdx = douglasPeuckerIndices(stage1, eps);
    // Always preserve explicit stationary/fixed event points too so no stationary span or event is dropped
    var keepSet = new Set(keptIdx);
    stage1.forEach(function (pt, idx) {
      if (pt.eventType || pt.isStationary || pt.source === 'CLOCK_IN' || pt.source === 'CLOCK_OUT' || pt.source === 'EVENT_GEOFENCE' || pt.source === 'EVENT_MOTION' || pt.isGap) {
        keepSet.add(idx);
      }
    });
    var sortedKeep = Array.from(keepSet).sort(function (a, b) { return a - b; });

    var result = [];
    for (var m = 0; m < sortedKeep.length; m++) {
      var curIdx = sortedKeep[m];
      var nextKeptIdx = m + 1 < sortedKeep.length ? sortedKeep[m + 1] : stage1.length;
      var itemCopy = Object.assign({}, stage1[curIdx]);
      var allCovered = Array.isArray(itemCopy.coveredIds) ? itemCopy.coveredIds.slice() : [];
      // Attach IDs of simplified intermediate points between curIdx and nextKeptIdx so they markSynced too
      for (var d = curIdx + 1; d < nextKeptIdx; d++) {
        if (Array.isArray(stage1[d].coveredIds)) {
          allCovered = allCovered.concat(stage1[d].coveredIds);
        }
      }
      itemCopy.coveredIds = allCovered;
      result.push(itemCopy);
    }
    return result;
  }

  function uuidToBytes16(uuidStr) {
    if (!uuidStr || typeof uuidStr !== 'string') return null;
    var hex = uuidStr.replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) return null;
    var out = new Uint8Array(16);
    for (var i = 0; i < 16; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function bytes16ToUuid(bytes) {
    if (!bytes || bytes.length !== 16) return null;
    var hex = '';
    for (var i = 0; i < 16; i++) {
      hex += ('0' + bytes[i].toString(16)).slice(-2);
    }
    return (
      hex.slice(0, 8) + '-' +
      hex.slice(8, 12) + '-' +
      hex.slice(12, 16) + '-' +
      hex.slice(16, 20) + '-' +
      hex.slice(20)
    );
  }

  function parseIsoSeconds(tsVal) {
    if (!tsVal) return Math.floor(Date.now() / 1000);
    if (typeof tsVal === 'number') return Math.floor(tsVal > 1e12 ? tsVal / 1000 : tsVal);
    var ms = Date.parse(String(tsVal));
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
  }

  /**
   * Delta-encode compressed records relative to previous record's lat/lng/timestamp.
   * Tuple layout per item:
   * [uuidBytes16OrStr, dLatE6, dLngE6, dtSec, accuracyInt, speedX10, headingDeg, batteryInt, sourceCode, stationaryEndDtSec]
   */
  function deltaEncodeRecords(records) {
    if (!Array.isArray(records) || records.length === 0) {
      return { v: 1, base: [0, 0, 0], items: [] };
    }
    var first = records[0];
    var baseLatE6 = toMicroDeg(first.lat !== undefined ? first.lat : first.latitude);
    var baseLngE6 = toMicroDeg(first.lng !== undefined ? first.lng : first.longitude);
    var baseTsSec = parseIsoSeconds(first.capturedAt || first.recorded_at);

    var prevLatE6 = baseLatE6;
    var prevLngE6 = baseLngE6;
    var prevTsSec = baseTsSec;

    var items = records.map(function (rec) {
      var curLatE6 = toMicroDeg(rec.lat !== undefined ? rec.lat : rec.latitude);
      var curLngE6 = toMicroDeg(rec.lng !== undefined ? rec.lng : rec.longitude);
      var curTsSec = parseIsoSeconds(rec.capturedAt || rec.recorded_at);

      var dLatE6 = curLatE6 - prevLatE6;
      var dLngE6 = curLngE6 - prevLngE6;
      var dtSec = curTsSec - prevTsSec;

      prevLatE6 = curLatE6;
      prevLngE6 = curLngE6;
      prevTsSec = curTsSec;

      var uuidBytes = uuidToBytes16(rec.clientUuid || rec.client_uuid);
      var uuidWire = uuidBytes || String(rec.clientUuid || rec.client_uuid || ('loc_' + (rec.id || 0)));
      var acc = rec.accuracy !== null && rec.accuracy !== undefined ? Math.round(Number(rec.accuracy)) : null;
      var spdX10 = rec.speed !== null && rec.speed !== undefined ? Math.round(Number(rec.speed) * 10) : null;
      var hdg = rec.heading !== null && rec.heading !== undefined ? Math.round(Number(rec.heading)) : null;
      var bat = rec.batteryLevel !== null && rec.batteryLevel !== undefined ? Math.round(Number(rec.batteryLevel)) : null;
      var srcStr = String(rec.source || 'AUTO_30MIN');
      var srcCode = Object.prototype.hasOwnProperty.call(SOURCE_TO_CODE, srcStr) ? SOURCE_TO_CODE[srcStr] : 0;

      var stEndDtSec = null;
      if (rec.isStationary && rec.stationaryTo) {
        stEndDtSec = Math.max(0, parseIsoSeconds(rec.stationaryTo) - curTsSec);
      } else if (rec.isGap && rec.gapEndAt) {
        stEndDtSec = Math.max(0, parseIsoSeconds(rec.gapEndAt) - curTsSec);
      }

      var eventTypeVal = rec.eventType || rec.event_type || null;
      return [uuidWire, dLatE6, dLngE6, dtSec, acc, spdX10, hdg, bat, srcCode, stEndDtSec, eventTypeVal];
    });

    return {
      v: 1,
      base: [baseLatE6, baseLngE6, baseTsSec],
      items: items,
    };
  }

  // Minimal RFC-compliant MessagePack encoder
  function encodeMsgPack(value) {
    var parts = [];
    var textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

    function pushByte(b) { parts.push(b & 0xff); }
    function pushBytes(arr) { for (var i = 0; i < arr.length; i++) parts.push(arr[i] & 0xff); }
    function pushUint16(v) { pushByte((v >> 8) & 0xff); pushByte(v & 0xff); }
    function pushUint32(v) {
      pushByte((v >>> 24) & 0xff);
      pushByte((v >>> 16) & 0xff);
      pushByte((v >>> 8) & 0xff);
      pushByte(v & 0xff);
    }

    function encodeStrBytes(str) {
      if (textEncoder) return textEncoder.encode(str);
      var utf8 = unescape(encodeURIComponent(str));
      var res = new Uint8Array(utf8.length);
      for (var i = 0; i < utf8.length; i++) res[i] = utf8.charCodeAt(i);
      return res;
    }

    function write(val) {
      if (val === null || val === undefined) {
        pushByte(0xc0);
        return;
      }
      if (typeof val === 'boolean') {
        pushByte(val ? 0xc3 : 0xc2);
        return;
      }
      if (typeof val === 'number') {
        if (Number.isInteger(val) && val >= -2147483648 && val <= 4294967295) {
          if (val >= 0) {
            if (val <= 0x7f) pushByte(val);
            else if (val <= 0xff) { pushByte(0xcc); pushByte(val); }
            else if (val <= 0xffff) { pushByte(0xcd); pushUint16(val); }
            else { pushByte(0xce); pushUint32(val); }
          } else {
            if (val >= -32) pushByte(val & 0xff);
            else if (val >= -128) { pushByte(0xd0); pushByte(val & 0xff); }
            else if (val >= -32768) { pushByte(0xd1); pushUint16(val & 0xffff); }
            else { pushByte(0xd2); pushUint32(val | 0); }
          }
          return;
        }
        pushByte(0xcb);
        var buf = new ArrayBuffer(8);
        new DataView(buf).setFloat64(0, val, false);
        pushBytes(new Uint8Array(buf));
        return;
      }
      if (val instanceof Uint8Array) {
        var bl = val.length;
        if (bl <= 0xff) { pushByte(0xc4); pushByte(bl); }
        else if (bl <= 0xffff) { pushByte(0xc5); pushUint16(bl); }
        else { pushByte(0xc6); pushUint32(bl); }
        pushBytes(val);
        return;
      }
      if (typeof val === 'string') {
        var sb = encodeStrBytes(val);
        var sl = sb.length;
        if (sl <= 31) pushByte(0xa0 | sl);
        else if (sl <= 0xff) { pushByte(0xd9); pushByte(sl); }
        else if (sl <= 0xffff) { pushByte(0xda); pushUint16(sl); }
        else { pushByte(0xdb); pushUint32(sl); }
        pushBytes(sb);
        return;
      }
      if (Array.isArray(val)) {
        var al = val.length;
        if (al <= 15) pushByte(0x90 | al);
        else if (al <= 0xffff) { pushByte(0xdc); pushUint16(al); }
        else { pushByte(0xdd); pushUint32(al); }
        for (var i = 0; i < al; i++) write(val[i]);
        return;
      }
      if (typeof val === 'object') {
        var keys = Object.keys(val);
        var kl = keys.length;
        if (kl <= 15) pushByte(0x80 | kl);
        else if (kl <= 0xffff) { pushByte(0xde); pushUint16(kl); }
        else { pushByte(0xdf); pushUint32(kl); }
        for (var k = 0; k < kl; k++) {
          write(keys[k]);
          write(val[keys[k]]);
        }
      }
    }

    write(value);
    return new Uint8Array(parts);
  }

  rootScope.trajectoryCodec = {
    SOURCE_TO_CODE: SOURCE_TO_CODE,
    CODE_TO_SOURCE: CODE_TO_SOURCE,
    roundCoord6: roundCoord6,
    toMicroDeg: toMicroDeg,
    haversineMeters: haversineMeters,
    perpendicularDistanceMeters: perpendicularDistanceMeters,
    douglasPeuckerIndices: douglasPeuckerIndices,
    compressTrajectoryWithStationary: compressTrajectoryWithStationary,
    deltaEncodeRecords: deltaEncodeRecords,
    encodeMsgPack: encodeMsgPack,
    uuidToBytes16: uuidToBytes16,
    bytes16ToUuid: bytes16ToUuid,
  };
})(typeof window !== 'undefined' ? window : self);
