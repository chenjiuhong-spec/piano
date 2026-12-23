/**
 * 拍照导入乐谱
 *   1. 用 vendor/homr-web 在浏览器内识别照片，得到 MusicXML（照片不会上传）
 *   2. 将 MusicXML 转为本页的曲目格式，保留音名并自动生成建议指法
 *   3. 保存到本机浏览器（IndexedDB），播放、循环与麦克风跟谱沿用 index.html 的功能
 *
 * 依赖 index.html 中的：SONGS、state、parsePitch、midiToPitch、selectSong、renderSongSelector、updateLiveNoteBar
 */
(() => {
  'use strict';

  // 取自 index.html 中的 ?v=，显示在导入窗口底部，便于确认浏览器用的是哪个版本
  const VERSION = new URL(document.currentScript.src).searchParams.get('v') || '未知';

  /* ==========================================================================
   * 1. 自动指法：动态规划，按相邻手指的舒适跨度选择整体最省力的组合
   * ======================================================================== */

  // 右手两指之间的半音跨度：[最小可行, 最小舒适, 最小放松, 最大放松, 最大舒适, 最大可行]
  const SPANS = {
    12: [-5, -3, 1, 5, 8, 10], 13: [-4, -2, 3, 7, 10, 12], 14: [-3, -1, 5, 9, 12, 14], 15: [-1, 1, 7, 10, 13, 15],
    23: [1, 1, 1, 2, 3, 5], 24: [1, 1, 3, 4, 5, 7], 25: [2, 2, 5, 6, 8, 10],
    34: [1, 1, 1, 2, 2, 4], 35: [1, 1, 3, 4, 5, 7], 45: [1, 1, 1, 2, 3, 5]
  };
  const BLACK = new Set([1, 3, 6, 8, 10]);
  const isBlack = midi => BLACK.has(((midi % 12) + 12) % 12);

  function spanCost(f1, n1, f2, n2) {
    if (f1 === f2) return n1 === n2 ? 0 : 5 + Math.min(Math.abs(n2 - n1), 12) * 0.5;
    if (n1 === n2) return 3;
    const [a, b, d] = f1 < f2 ? [f1, f2, n2 - n1] : [f2, f1, n1 - n2];
    const [minP, minC, minR, maxR, maxC, maxP] = SPANS[a * 10 + b];
    let cost = 0;
    if (d < 0 && d >= minC) return b === 2 ? 5 : 3.5; // 拇指穿越：可行，但不宜频繁，且在 3、4 指后更自然
    if (d < minR) cost += minR - d;
    if (d > maxR) cost += d - maxR;
    if (d < minC) cost += (minC - d) * 2;
    if (d > maxC) cost += (d - maxC) * 2;
    if (d < minP) cost += (minP - d) * 8;
    if (d > maxP) cost += (d - maxP) * 8;
    return Math.min(cost, 60);
  }

  function fingerCombos(count) {
    const out = [];
    const walk = (from, picked) => {
      if (picked.length === count) return void out.push(picked);
      for (let f = from; f <= 5; f++) walk(f + 1, [...picked, f]);
    };
    walk(1, []);
    return out;
  }
  const COMBOS = [0, 1, 2, 3, 4, 5].map(fingerCombos);

  /** items: [{ midis: 由低到高, start, end }]；返回每项由低到高的指法数组（超过 5 个音为 null） */
  function assignFingers(items, hand) {
    const result = items.map(() => null);
    // 左手与右手镜像：把音高取反后用同一套规则
    const usable = items
      .map((item, i) => ({ i, start: item.start, end: item.end, midis: item.midis, notes: hand === 'lh' ? item.midis.map(m => -m).reverse() : item.midis }))
      .filter(item => item.notes.length >= 1 && item.notes.length <= 5);
    if (!usable.length) return result;

    const ownCost = (item, combo) => {
      let cost = 0;
      combo.forEach((f, k) => {
        const black = isBlack(Math.abs(item.notes[k]));
        if (black && f === 1) cost += 2;
        if (black && f === 5) cost += 1;
        if (f === 4) cost += 0.4;
        if (k) cost += spanCost(combo[k - 1], item.notes[k - 1], f, item.notes[k]) * 1.5;
      });
      return cost;
    };

    let previous = null;
    const trail = [];
    usable.forEach((item, n) => {
      const before = usable[n - 1];
      const gap = before ? item.start - before.end : 0;
      const weight = gap >= 1 ? 0.25 : 1; // 有休止时可以从容换把位
      const row = COMBOS[item.notes.length].map(combo => {
        let best = 0;
        let from = -1;
        if (before) {
          best = Infinity;
          previous.forEach((p, k) => {
            let move = 0;
            p.combo.forEach((f1, a) => combo.forEach((f2, b) => { move += spanCost(f1, before.notes[a], f2, item.notes[b]); }));
            const cost = p.cost + (move / (p.combo.length * combo.length)) * weight;
            if (cost < best) { best = cost; from = k; }
          });
        }
        return { combo, cost: best + ownCost(item, combo), from };
      });
      trail.push(row);
      previous = row;
    });

    let at = previous.reduce((best, cell, k) => (cell.cost < previous[best].cost ? k : best), 0);
    for (let n = usable.length - 1; n >= 0; n--) {
      const cell = trail[n][at];
      result[usable[n].i] = hand === 'lh' ? [...cell.combo].reverse() : cell.combo;
      at = cell.from;
    }
    return result;
  }

  /* ==========================================================================
   * 2. MusicXML → 曲目
   * ======================================================================== */
  const TYPES = ['breve', 'whole', 'half', 'quarter', 'eighth', '16th', '32nd', '64th'];
  const TYPE_BEATS = { breve: 8, whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625 };

  const child = (el, tag) => [...el.children].find(c => c.tagName === tag);
  const text = (el, tag) => child(el, tag)?.textContent.trim();
  const num = (el, tag, fallback) => { const v = parseFloat(text(el, tag)); return Number.isFinite(v) ? v : fallback; };

  /** 音名：保留乐谱写法；重升、重降换成等音，便于显示和跟谱 */
  function pitchName(step, alter, octave) {
    if (Math.abs(alter) <= 1) return `${step}${alter === 1 ? '#' : alter === -1 ? 'b' : ''}${octave}`;
    return midiToPitch(parsePitch(`${step}${octave}`).midi + alter);
  }

  function typeFromBeats(beats) {
    return TYPES.find(t => beats >= TYPE_BEATS[t] - 0.001) || '64th';
  }

  /**
   * 识谱引擎有时会把谱面上方的连线、指法误认成 8va，使整行升高八度。
   * 比较该段与前后音的衔接：按谱面原位更连贯时，判定为误识别并还原。返回被还原的小节区间（从 0 起）。
   */
  function undoFalseOctaveShifts(measures, shifts) {
    const before = (a, b) => a.measure < b.measure || (a.measure === b.measure && a.on < b.on - 0.001);
    const merged = [];
    shifts.forEach(s => {
      // 跨行的同一段 8va 会逐行重复标记，先合并
      const last = merged.filter(x => x.staff === s.staff).pop();
      const touches = last && last.octaves === s.octaves
        && !measures.slice(Math.min(last.to.measure, measures.length), s.from.measure + 1).some((m, k) => m.notes.some(n => {
          const at = { measure: last.to.measure + k, on: n.on };
          return n.staff === s.staff && !before(at, last.to) && before(at, s.from);
        }));
      if (touches) last.to = s.to;
      else merged.push({ ...s });
    });

    const undone = [];
    merged.forEach(({ staff, octaves, from, to }) => {
      // 每个时刻取最高音代表旋律
      const line = [];
      measures.forEach((m, measure) => {
        const tops = new Map();
        m.notes.filter(n => n.staff === staff).forEach(n => tops.set(n.on, Math.max(tops.get(n.on) ?? -Infinity, n.midi)));
        [...tops].sort((a, b) => a[0] - b[0]).forEach(([on, midi]) => line.push({ measure, on, midi }));
      });
      const inside = x => !before(x, from) && before(x, to);
      const first = line.findIndex(inside);
      if (first < 0) return;
      let last = first;
      while (last + 1 < line.length && inside(line[last + 1])) last++;
      const leap = lift => (first > 0 ? Math.abs(line[first].midi - lift - line[first - 1].midi) : 0)
        + (last + 1 < line.length ? Math.abs(line[last].midi - lift - line[last + 1].midi) : 0);
      if (leap(octaves * 12) >= leap(0)) return;
      measures.forEach((m, measure) => m.notes.forEach(n => {
        if (n.staff !== staff || !inside({ measure, on: n.on })) return;
        n.midi -= octaves * 12;
        n.name = n.name.replace(/\d+$/, o => String(Number(o) - octaves));
      }));
      undone.push([line[first].measure, line[last].measure]);
    });
    return undone;
  }

  function readPart(part) {
    let divisions = 1;
    let nominal = 4;
    let time = [4, 4];
    let firstTime = null;
    let tempo = null;
    const clefs = {};
    const shifts = []; // 8va / 8vb 的起止
    const openShifts = new Map();
    const openClefs = new Map();
    const measures = [...part.children].filter(c => c.tagName === 'measure').map((measureEl, measureIdx) => {
      let cursor = 0;
      let last = 0;
      let len = 0;
      const notes = [];
      let repeats = false;
      for (const el of measureEl.children) {
        if (el.tagName === 'attributes') {
          divisions = num(el, 'divisions', divisions);
          const t = child(el, 'time');
          if (t) {
            const beats = num(t, 'beats', 4);
            const beatType = num(t, 'beat-type', 4);
            if (beats > 0 && beatType > 0) {
              time = [beats, beatType];
              nominal = beats * 4 / beatType;
              firstTime = firstTime || time;
            }
          }
          [...el.children].filter(c => c.tagName === 'clef').forEach(c => {
            const staff = c.getAttribute('number') || '1';
            clefs[staff] = clefs[staff] || text(c, 'sign');
            // 高/低八度谱号同样可能是误识别，按一段移动八度处理，到下一个谱号为止
            const at = { measure: measureIdx, on: cursor };
            const running = openClefs.get(staff);
            if (running) { running.to = at; openClefs.delete(staff); }
            const octaves = num(c, 'clef-octave-change', 0);
            if (octaves) {
              const started = { staff, octaves, from: at, to: { measure: Infinity, on: 0 } };
              shifts.push(started);
              openClefs.set(staff, started);
            }
          });
        } else if (el.tagName === 'backup') {
          cursor -= num(el, 'duration', 0) / divisions;
        } else if (el.tagName === 'forward') {
          cursor += num(el, 'duration', 0) / divisions;
          len = Math.max(len, cursor);
        } else if (el.tagName === 'barline') {
          if (child(el, 'repeat')) repeats = true;
        } else if (el.tagName === 'note') {
          if (child(el, 'grace')) continue; // 装饰音不占时值，不参与播放
          const dur = num(el, 'duration', 0) / divisions;
          const isChord = Boolean(child(el, 'chord'));
          const on = isChord ? last : cursor;
          if (!isChord) { last = cursor; cursor += dur; len = Math.max(len, cursor); }
          const p = child(el, 'pitch');
          if (p && dur > 0) {
            const name = pitchName(text(p, 'step'), num(p, 'alter', 0), num(p, 'octave', 4));
            const mod = child(el, 'time-modification');
            const type = text(el, 'type');
            notes.push({
              staff: text(el, 'staff') || '1', on, dur, name, midi: parsePitch(name).midi,
              type: TYPES.includes(type) ? type : typeFromBeats(dur),
              dots: [...el.children].filter(c => c.tagName === 'dot').length,
              tuplet: mod ? text(mod, 'actual-notes') : null,
              tieStop: [...el.children].some(c => c.tagName === 'tie' && c.getAttribute('type') === 'stop')
            });
          }
        }
        const shift = el.tagName === 'direction' ? el.querySelector('octave-shift') : null;
        if (shift) {
          const staff = text(el, 'staff') || '1';
          const at = { measure: measureIdx, on: cursor };
          const running = openShifts.get(staff);
          if (running) { running.to = at; openShifts.delete(staff); }
          const type = shift.getAttribute('type');
          if (type === 'down' || type === 'up') {
            const octaves = (shift.getAttribute('size') === '15' ? 2 : 1) * (type === 'down' ? 1 : -1);
            const started = { staff, octaves, from: at, to: { measure: Infinity, on: 0 } };
            shifts.push(started);
            openShifts.set(staff, started);
          }
        }
        const sound = el.tagName === 'sound' ? el : el.querySelector?.('sound[tempo]');
        if (sound?.getAttribute('tempo') && tempo === null) tempo = parseFloat(sound.getAttribute('tempo'));
      }
      return { notes, len, nominal, time, repeats };
    });
    return { measures, shifts, clefs, tempo, time: firstTime || time, staves: new Set(measures.flatMap(m => m.notes.map(n => n.staff))) };
  }

  /** 选出左右手：优先两行谱的钢琴声部，其次两个单行声部，最后单行谱 */
  function pickHands(parts) {
    const piano = parts.find(p => p.staves.has('2') || p.clefs['2']);
    if (piano) return { main: piano, tag: n => (n.staff === '1' ? 'rh' : 'lh'), other: null, skipped: parts.length - 1 };
    if (parts.length >= 2) return { main: parts[0], tag: () => 'rh', other: parts[1], skipped: parts.length - 2 };
    const hand = parts[0].clefs['1'] === 'F' ? 'lh' : 'rh';
    return { main: parts[0], tag: () => hand, other: null, skipped: 0 };
  }

  function convertMusicXml(xml, { id, title, source }) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror') || doc.documentElement.tagName !== 'score-partwise') {
      throw new Error('不是有效的 MusicXML 文件（需要 score-partwise 格式）');
    }
    const parts = [...doc.documentElement.children].filter(c => c.tagName === 'part').map(readPart);
    if (!parts.some(p => p.staves.size)) throw new Error('没有识别到任何音符');
    const { main, tag, other, skipped } = pickHands(parts);
    // 直接导入的 MusicXML 视为已校对，保留其中的 8va
    const undone = source === 'xml' ? [] : [main, other].filter(Boolean).flatMap(p => undoFalseOctaveShifts(p.measures, p.shifts));

    // 合并两个声部，并把超出拍号的小节拆开，保证所有音符都能播放
    const raw = [];
    const suspects = [];
    main.measures.forEach((m, i) => {
      const o = other?.measures[i];
      const notes = [...m.notes.map(n => ({ ...n, hand: tag(n) })), ...(o ? o.notes.map(n => ({ ...n, hand: 'lh' })) : [])];
      const len = Math.max(m.len, o?.len || 0);
      if (len - m.nominal > 0.01) {
        suspects.push(raw.length + 1);
        for (let from = 0; from < len - 0.01; from += m.nominal) {
          raw.push({
            nominal: m.nominal, len: Math.min(m.nominal, len - from),
            notes: notes.filter(n => n.on >= from - 0.001 && n.on < from + m.nominal - 0.001).map(n => ({ ...n, on: n.on - from }))
          });
        }
      } else {
        if (len < m.nominal - 0.01 && len > 0 && i > 0 && i < main.measures.length - 1) suspects.push(raw.length + 1);
        raw.push({ nominal: m.nominal, len: len || m.nominal, notes });
      }
    });

    const beatsPerMeasure = Math.max(...raw.map(m => m.nominal));
    // 弱起小节靠右对齐，与印刷乐谱的拍位一致
    if (raw[0].len < raw[0].nominal - 0.01 && raw[0].notes.length) {
      const shift = raw[0].nominal - raw[0].len;
      raw[0].notes.forEach(n => { n.on += shift; });
      raw[0].len = raw[0].nominal;
    }

    // 步进精度：能整除所有起音与小节长度的最小值
    const fits = grid => raw.every(m => [m.len, beatsPerMeasure, ...m.notes.map(n => n.on)].every(v => Math.abs(v * grid - Math.round(v * grid)) < 0.02));
    const stepsPerBeat = [2, 4, 6, 8, 12, 24].find(fits) || 24;
    const snap = v => Math.round(v * stepsPerBeat) / stepsPerBeat;

    let clock = 0; // 实际演奏时间，用于判断连音线是否真的相接
    const open = new Map();
    const measures = raw.map(m => {
      const hands = { rh: new Map(), lh: new Map() };
      [...m.notes].sort((a, b) => a.on - b.on).forEach(n => {
        const on = snap(n.on);
        const key = `${n.hand}${n.midi}`;
        const held = open.get(key);
        const start = clock + n.on;
        const tied = Boolean(n.tieStop && held && Math.abs(held.end - start) < 0.05);
        const note = { name: n.name, midi: n.midi, dur: n.dur, sound: n.dur, tied, n };
        if (tied) { held.note.sound += n.dur; held.end = start + n.dur; }
        else open.set(key, { note, end: start + n.dur });
        const slot = hands[n.hand].get(on) || [];
        const same = slot.find(x => x.midi === n.midi);
        if (!same) slot.push(note);
        else if (same.dur < n.dur) { same.dur = n.dur; same.sound = Math.max(same.sound, n.dur); }
        hands[n.hand].set(on, slot);
      });
      clock += m.len;
      return { hands, len: snap(m.len) };
    });

    const outMeasures = measures.map(m => {
      const build = hand => [...m.hands[hand].entries()].sort((a, b) => a[0] - b[0]).map(([beat, slot]) => {
        slot.sort((a, b) => a.midi - b.midi);
        const shortest = slot.reduce((a, b) => (b.dur < a.dur ? b : a));
        const event = {
          beat, pitches: slot.map(x => x.name), dur: Math.max(snap(shortest.dur), 1 / stepsPerBeat), durs: slot.map(x => x.sound),
          type: shortest.n.type, dots: shortest.n.dots
        };
        if (shortest.n.tuplet) event.tuplet = shortest.n.tuplet;
        const tied = slot.filter(x => x.tied).map(x => x.name);
        if (tied.length) event.tied = tied;
        return event;
      });
      const measure = { rh: build('rh'), lh: build('lh') };
      if (m.len < beatsPerMeasure - 0.001) measure.len = m.len;
      return measure;
    });

    // 指法
    ['rh', 'lh'].forEach(hand => {
      const list = [];
      outMeasures.forEach((m, i) => m[hand].forEach(ev => {
        if (ev.tied && ev.tied.length === ev.pitches.length) return;
        const start = i * beatsPerMeasure + ev.beat;
        list.push({ ev, start, end: start + ev.dur, midis: ev.pitches.map(p => parsePitch(p).midi) });
      }));
      assignFingers(list, hand).forEach((fingers, k) => {
        if (fingers) list[k].ev.finger = fingers.length === 1 ? fingers[0] : fingers.join('/');
      });
    });

    const activeSteps = new Set();
    const perMeasure = Math.round(beatsPerMeasure * stepsPerBeat);
    outMeasures.forEach((m, i) => {
      const base = i * perMeasure;
      for (let b = 0; b < beatsPerMeasure - 0.001; b++) activeSteps.add(base + b * stepsPerBeat);
      [...m.rh, ...m.lh].forEach(ev => {
        activeSteps.add(base + Math.round(ev.beat * stepsPerBeat));
        activeSteps.add(base + Math.round((ev.beat + ev.dur) * stepsPerBeat));
      });
    });

    const [top, bottom] = main.time;
    const warnings = [];
    undone.forEach(([a, b]) => warnings.push(`第 ${a + 1}${b > a ? `–${b + 1}` : ''} 小节的音高已自动校正，如有疑问可对照原谱`));
    if (suspects.length) warnings.push(`第 ${suspects.slice(0, 12).join('、')}${suspects.length > 12 ? ' 等' : ''} 小节的拍数与拍号不符，可能识别有误，请对照原谱`);
    if (parts.some(p => p.measures.some(m => m.repeats))) warnings.push('乐谱中有反复记号，播放时只按顺序弹一遍');
    if (skipped > 0) warnings.push('乐谱包含钢琴以外的声部，只导入了左右手');

    return {
      song: {
        id, title, imported: true,
        subtitle: `拍照导入 · ${top}/${bottom}拍 · 共${outMeasures.length}小节`,
        composer: '音名与指法由程序自动生成',
        timeSigTop: top, timeSigBottom: bottom, beatsPerMeasure, stepsPerBeat, activeSteps,
        beamUnit: bottom === 8 && top % 3 === 0 ? 1.5 : 1,
        defaultTempo: Math.max(40, Math.min(130, Math.round(main.tempo || 80))),
        tip: ['自动识别的乐谱可能有个别错误，请对照原谱练习；指法为自动生成的建议，可按自己的手调整。', ...warnings].join(' '),
        measures: outMeasures,
        ...layoutFor(outMeasures, beatsPerMeasure)
      },
      warnings
    };
  }

  /** 每行小节数、上下留白与键盘范围 */
  function layoutFor(measures, beatsPerMeasure) {
    const needed = measures.map(m => Math.max(120, ...['rh', 'lh'].flatMap(hand => m[hand].slice(1).map((ev, i) => {
      const before = m[hand][i];
      const width = e => Math.max(e.pitches.join('/').length * 5.8, 14);
      return ((width(before) + width(ev)) / 2 + 4) / (ev.beat - before.beat) * beatsPerMeasure + 32;
    }))));
    const widest = Math.max(...needed); // 以最密的小节为准，避免音名重叠
    const steps = hand => measures.flatMap(m => m[hand].flatMap(ev => ev.pitches.map(p => parsePitch(p).diatonicStep)));
    const highest = Math.max(30, ...steps('rh'));
    const lowest = Math.min(18, ...steps('lh'));
    const midis = measures.flatMap(m => [...m.rh, ...m.lh].flatMap(ev => ev.pitches.map(p => parsePitch(p).midi)));
    // 键盘按整八度扩展：左端为 C，右端为 C（钢琴最低音为 A0）
    const low = Math.max(21, Math.min(48, Math.floor(Math.min(...midis) / 12) * 12));
    const high = Math.min(108, Math.max(84, Math.ceil(Math.max(...midis) / 12) * 12));
    return {
      measuresPerLine: Math.max(1, Math.min(4, Math.floor(776 / widest))),
      padTop: Math.max(0, Math.ceil(56 - (98 - (highest - 30) * 5.5))),
      padBottom: Math.max(0, Math.ceil(176 - (lowest - 26) * 5.5 + 72 - 290)),
      keyRange: [low, high]
    };
  }

  /* ==========================================================================
   * 3. 本机保存 (IndexedDB)
   * ======================================================================== */
  const store = {
    db: null,
    open() {
      this.db = this.db || new Promise((resolve, reject) => {
        const request = indexedDB.open('piano-imported-scores', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('scores', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return this.db;
    },
    async run(mode, action) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('scores', mode);
        const request = action(tx.objectStore('scores'));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    },
    all() { return this.run('readonly', s => s.getAll()); },
    put(record) { return this.run('readwrite', s => s.put(record)); },
    remove(id) { return this.run('readwrite', s => s.delete(id)); }
  };

  /* ==========================================================================
   * 4. 识谱引擎 (vendor/homr-web)，仅在第一次识别时加载
   * ======================================================================== */
  const MODEL_CACHE = 'homr-web-models';
  let reader = null;
  let onEngineProgress = () => {};

  async function loadModel(model, signal, onBytes) {
    const cache = 'caches' in window ? await caches.open(MODEL_CACHE).catch(() => null) : null;
    const kept = await cache?.match(model.url);
    if (kept) { onBytes(model.bytes); return new Uint8Array(await kept.arrayBuffer()); }
    const response = await fetch(model.url, { signal });
    if (!response.ok || !response.body) throw new Error(`模型下载失败 (${response.status})`);
    const bytes = new Uint8Array(model.bytes);
    let length = 0;
    const stream = response.body.getReader();
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      if (length + value.length > model.bytes) throw new Error('模型文件大小不符');
      bytes.set(value, length);
      length += value.length;
      onBytes(value.length);
    }
    if (length !== model.bytes) throw new Error('模型下载不完整');
    await cache?.put(model.url, new Response(bytes)).catch(() => {});
    return bytes;
  }

  async function recognise(files, signal, show) {
    if (location.protocol === 'file:') {
      throw new Error('识谱需要通过网址打开本页（如 GitHub Pages），直接双击 index.html 时无法使用。');
    }
    onEngineProgress = ({ step, done, total }) => {
      if (step === 'pages') show(done < total ? `正在识别第 ${done + 1} 页，共 ${total} 页…` : '识别完成，正在按页序合并…', done / total);
    };
    if (!reader) {
      show('正在加载识谱引擎…', 0);
      const base = new URL('vendor/homr-web/', document.baseURI);
      const engine = await import(new URL('homr-web.js', base).href);
      const total = engine.MODELS.reduce((sum, m) => sum + m.bytes, 0);
      let loaded = 0;
      try {
        reader = await engine.createReader({
          assets: new URL('pdfjs/', base),
          onProgress: p => onEngineProgress(p),
          loadModel: model => loadModel(model, signal, bytes => {
            loaded += bytes;
            if (total) show(`正在准备识谱模型：${Math.round(loaded / 1e6)} / ${Math.round(total / 1e6)} MB（仅首次需要下载）`, loaded / total);
          })
        });
      } catch (error) {
        // 只有模型文件本身损坏时才清除缓存，避免无谓地重新下载
        if (/not the expected one|can't be started/.test(error.message) && 'caches' in window) await caches.delete(MODEL_CACHE).catch(() => {});
        throw error;
      }
      signal.throwIfAborted();
    }
    show(`正在识别第 1 页（共 ${files.length} 个文件），每页可能需要几十秒…`, 0);
    return reader.read(files, { signal });
  }

  const FAILURES = {
    'no-music': '没有在照片中找到五线谱。请拍得更正、更清晰，并让整页乐谱入镜。',
    unreadable: '有照片无法打开。请使用 JPG、PNG 或 WebP 格式（iPhone 的 HEIC 照片需先转为 JPG）。',
    'too-large': '文件太大，请减少页数或缩小照片。',
    memory: '浏览器内存不足。请关闭其它标签页，或一次少传几页。'
  };

  /** 把失败原因说清楚：网站服务断开、模型下载失败、模型损坏是三种不同的情况 */
  function explain(error) {
    const detail = error.message || String(error);
    if (/could not start|dynamically imported module|Importing a module script/i.test(detail)) {
      return ['127.0.0.1', 'localhost'].includes(location.hostname)
        ? '识谱程序无法启动：本机的网站服务已停止。请双击项目文件夹里的 start.bat 重新启动，再刷新本页。'
        : '识谱程序无法启动：无法从网站读取程序文件。请检查网络并刷新本页后重试。';
    }
    if (/not the expected one|can't be started/.test(detail)) {
      return `识谱模型无法使用，已清除本机缓存，请重试（会重新下载约 175 MB）。\n详细原因：${detail}`;
    }
    if (error.kind === 'model') return `识谱模型下载失败，请检查能否访问 huggingface.co，然后重试。\n详细原因：${detail}`;
    return FAILURES[error.kind] || `识别失败：${detail}`;
  }

  /* ==========================================================================
   * 5. 导入界面
   * ======================================================================== */
  const dialog = document.createElement('dialog');
  dialog.className = 'no-print w-full max-w-2xl rounded-2xl p-0 shadow-2xl backdrop:bg-slate-900/50';
  dialog.innerHTML = `
    <div class="p-5 space-y-4 text-sm text-slate-700">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold text-slate-900">📷 导入乐谱</h2>
        <button type="button" data-id="close" aria-label="关闭" class="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600">✕</button>
      </div>
      <p>按顺序添加每一页的照片，程序会识别为五线谱，并自动加上音名和建议指法。照片只在本机处理，不会上传。</p>
      <div class="flex flex-wrap gap-2">
        <button type="button" data-id="pick" class="px-3 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white font-semibold">选择照片（可多选）</button>
        <button type="button" data-id="shoot" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 font-semibold">拍一页</button>
        <button type="button" data-id="xml" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 font-semibold">导入 MusicXML</button>
        <input type="file" data-id="pickInput" accept="image/*,application/pdf" multiple class="hidden">
        <input type="file" data-id="shootInput" accept="image/*" capture="environment" class="hidden">
        <input type="file" data-id="xmlInput" accept=".musicxml,.xml" class="hidden">
      </div>
      <p data-id="orderHint" class="hidden rounded-xl bg-amber-50 text-amber-900 px-3 py-2">请确认下面的页序与乐谱一致，识别会严格按“第 1 页、第 2 页…”的顺序进行。顺序不对时，用 ← → 调整。</p>
      <ol data-id="pages" class="grid grid-cols-2 sm:grid-cols-4 gap-3"></ol>
      <div data-id="ready" class="hidden flex flex-wrap items-center gap-2">
        <input type="text" data-id="title" maxlength="40" placeholder="曲名（可不填）" class="flex-1 min-w-[10rem] border border-slate-300 rounded-xl px-3 py-2">
        <button type="button" data-id="start" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold">开始识别</button>
      </div>
      <div data-id="working" class="hidden space-y-2">
        <div class="flex items-center justify-between gap-2"><span data-id="step"></span><button type="button" data-id="cancel" class="shrink-0 px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200">取消</button></div>
        <progress data-id="bar" max="1" class="w-full"></progress>
      </div>
      <p data-id="message" role="status" class="hidden rounded-xl px-3 py-2 whitespace-pre-line"></p>
      <div data-id="library" class="hidden pt-3 border-t border-slate-200">
        <h3 class="font-bold text-slate-900 mb-2">我的乐谱（保存在本机浏览器）</h3>
        <ul data-id="list" class="space-y-1.5"></ul>
      </div>
      <p class="text-xs text-slate-400 pt-2 border-t border-slate-100">
        Uses homr (<a class="underline" href="https://github.com/liebharc/homr" target="_blank" rel="noopener">https://github.com/liebharc/homr</a>), licensed under AGPL-3.0 ·
        浏览器版 <a class="underline" href="https://github.com/claudiamatosa/homr-web/tree/e00a5db3bc922916e5633c63ad7560901eabbe20" target="_blank" rel="noopener">homr-web 源码</a> ·
        homr model weights by the homr contributors, CC BY-SA 4.0 ·
        <a class="underline" href="vendor/homr-web/NOTICE.md" target="_blank">许可说明</a> · 程序版本 <span data-id="version"></span>
      </p>
    </div>`;
  document.body.appendChild(dialog);
  const ui = Object.fromEntries([...dialog.querySelectorAll('[data-id]')].map(el => [el.dataset.id, el]));
  ui.version.textContent = VERSION;
  const toggle = (el, visible) => el.classList.toggle('hidden', !visible);

  let pages = []; // [{ file, url }]
  let job = null;

  function say(message, isError = false) {
    ui.message.textContent = message;
    ui.message.classList.toggle('bg-rose-50', isError);
    ui.message.classList.toggle('text-rose-800', isError);
    ui.message.classList.toggle('bg-emerald-50', !isError);
    ui.message.classList.toggle('text-emerald-900', !isError);
    toggle(ui.message, Boolean(message));
  }

  function show(message, value) {
    ui.step.textContent = message;
    ui.bar.value = Math.min(1, value);
  }

  function button(label, title, onClick, disabled = false) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.title = title;
    el.setAttribute('aria-label', title);
    el.disabled = disabled;
    el.className = 'px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 disabled:opacity-30';
    el.addEventListener('click', onClick);
    return el;
  }

  function renderPages() {
    ui.pages.replaceChildren(...pages.map((page, i) => {
      const item = document.createElement('li');
      item.className = 'border border-slate-200 rounded-xl p-2 space-y-1.5 text-center';
      const label = document.createElement('div');
      label.className = 'inline-block px-2 py-0.5 rounded-full bg-blue-700 text-white text-sm font-bold';
      label.textContent = `第 ${i + 1} 页`;
      const fileName = document.createElement('div');
      fileName.className = 'text-[11px] text-slate-500 truncate';
      fileName.textContent = fileName.title = page.file.name;
      let preview;
      if (page.file.type === 'application/pdf') {
        preview = document.createElement('div');
        preview.textContent = 'PDF';
      } else {
        preview = document.createElement('img');
        preview.src = page.url;
        preview.alt = `第 ${i + 1} 页预览`;
      }
      preview.className = 'h-28 w-full object-contain bg-slate-50 rounded-lg';
      const swap = to => { [pages[i], pages[to]] = [pages[to], pages[i]]; renderPages(); };
      const tools = document.createElement('div');
      tools.className = 'flex justify-center gap-1 text-xs';
      tools.append(
        button('←', '前移一页', () => swap(i - 1), i === 0 || Boolean(job)),
        button('→', '后移一页', () => swap(i + 1), i === pages.length - 1 || Boolean(job)),
        button('✕', '移除这一页', () => { URL.revokeObjectURL(page.url); pages.splice(i, 1); renderPages(); }, Boolean(job))
      );
      item.append(label, preview, fileName, tools);
      return item;
    }));
    toggle(ui.ready, pages.length > 0 && !job);
    toggle(ui.orderHint, pages.length > 1 && !job);
  }

  /**
   * 一次多选时，系统给出的文件顺序不一定是页码顺序（Windows 常把最后点选的排在最前），需要重新排序：
   *   1. 文件名只有编号不同（IMG_0001、第2页、scan (3)…）→ 按编号，10 排在 2 之后
   *   2. 否则按拍摄/保存时间；时间也相同则保持原顺序
   */
  function inPageOrder(files) {
    const numerals = '零一二三四五六七八九';
    const chineseToNumber = t => {
      if (!t.includes('十')) return [...t].map(ch => numerals.indexOf(ch)).join('');
      const [tens, ones] = t.split('十');
      return String((tens ? numerals.indexOf(tens) : 1) * 10 + (ones ? numerals.indexOf(ones) : 0));
    };
    const nameOf = file => file.name.replace(/\.[^.]+$/, '').toLowerCase()
      .replace(/第([零一二三四五六七八九十]+)/g, (_, t) => `第${chineseToNumber(t)}`);
    const pattern = file => nameOf(file).replace(/\s*\(\d+\)$/, '').replace(/\d+/g, '#');
    const names = new Set(files.map(nameOf));
    if (names.size === files.length && new Set(files.map(pattern)).size === 1) {
      return [...files].sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'en', { numeric: true }));
    }
    return [...files].sort((a, b) => a.lastModified - b.lastModified);
  }

  function addPages(files) {
    if (!files.length) return;
    pages.push(...inPageOrder(files).map(file => ({ file, url: URL.createObjectURL(file) })));
    say('');
    renderPages();
  }

  function clearPages() {
    pages.forEach(p => URL.revokeObjectURL(p.url));
    pages = [];
    renderPages();
  }

  const importedSongs = () => SONGS.filter(s => s.imported);

  function renderLibrary() {
    const songs = importedSongs();
    toggle(ui.library, songs.length > 0);
    ui.list.replaceChildren(...songs.map(song => {
      const item = document.createElement('li');
      item.className = 'flex items-center gap-2';
      const name = document.createElement('span');
      name.className = 'flex-1 truncate';
      name.textContent = `${song.title}（${song.measures.length} 小节）`;
      item.append(
        name,
        button('打开', '打开这首乐谱', () => { selectSong(SONGS.indexOf(song)); dialog.close(); }),
        button('下载 MusicXML', '下载后可在 MuseScore 等软件中修正，再重新导入', () => download(song)),
        button('删除', '从本机删除这首乐谱', async () => {
          if (!confirm(`确定删除“${song.title}”吗？删除后无法恢复。`)) return;
          try { await store.remove(song.id); } catch (error) { return say(`删除失败：${error.message}`, true); }
          if (SONGS[state.currentSongIndex] === song) selectSong(0); // 先切走，再移除
          const current = SONGS[state.currentSongIndex];
          SONGS.splice(SONGS.indexOf(song), 1);
          state.currentSongIndex = SONGS.indexOf(current);
          renderSongSelector();
          renderLibrary();
        })
      );
      return item;
    }));
  }

  function download(song) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([song.sourceXml], { type: 'application/vnd.recordare.musicxml+xml' }));
    link.download = `${song.title.replace(/[\\/:*?"<>|]/g, '_')}.musicxml`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  function addSong(record) {
    const { song, warnings } = convertMusicXml(record.xml, record);
    song.sourceXml = record.xml;
    SONGS.push(song);
    return { song, warnings };
  }

  async function finishImport(xml, title, source, notes = []) {
    const record = { id: `import-${Date.now()}`, title: title || `导入乐谱 ${importedSongs().length + 1}`, xml, source, createdAt: Date.now() };
    const { song, warnings } = addSong(record);
    try { await store.put(record); } catch (error) { console.warn(error); warnings.push('浏览器不允许保存数据，刷新页面后需要重新导入'); }
    selectSong(SONGS.indexOf(song));
    updateLiveNoteBar(`已导入：${song.title}（共 ${song.measures.length} 小节），可以播放或开启麦克风跟谱`);
    renderLibrary();
    say([`✅ 导入成功：“${song.title}”，共 ${song.measures.length} 小节。关闭本窗口即可播放或跟谱。`, ...notes, ...warnings].join('\n• '));
  }

  async function start() {
    if (job || !pages.length) return;
    job = new AbortController();
    say('');
    renderPages();
    toggle(ui.working, true);
    try {
      const { musicXml, warnings } = await recognise(pages.map(p => p.file), job.signal, show);
      const notes = warnings.map(w => {
        const where = `第 ${w.file} 个文件${w.page > 1 ? `第 ${w.page} 页` : ''}`;
        if (w.kind === 'empty-page') return `${where}没有找到五线谱，已跳过`;
        if (w.kind === 'low-resolution') return `${where}不够清晰，识别可能有较多错误，建议靠近重拍`;
        return null;
      }).filter(Boolean);
      await finishImport(musicXml, ui.title.value.trim(), 'photo', notes);
      ui.title.value = '';
      job = null;
      clearPages();
    } catch (error) {
      if (job?.signal.aborted) say('已取消识别。', true);
      else { console.error(error); say(explain(error), true); }
      if (error.kind === 'memory' || error.kind === 'model') { reader?.close(); reader = null; }
    } finally {
      job = null;
      toggle(ui.working, false);
      renderPages();
    }
  }

  const takeFiles = input => { const files = [...input.files]; input.value = ''; return files; };
  ui.pick.addEventListener('click', () => ui.pickInput.click());
  ui.shoot.addEventListener('click', () => ui.shootInput.click());
  ui.xml.addEventListener('click', () => ui.xmlInput.click());
  ui.pickInput.addEventListener('change', () => addPages(takeFiles(ui.pickInput)));
  ui.shootInput.addEventListener('change', () => addPages(takeFiles(ui.shootInput)));
  ui.xmlInput.addEventListener('change', async () => {
    const [file] = takeFiles(ui.xmlInput);
    if (!file) return;
    try { await finishImport(await file.text(), file.name.replace(/\.(musicxml|xml)$/i, '').slice(0, 40), 'xml'); }
    catch (error) { say(`导入失败：${error.message}`, true); }
  });
  ui.start.addEventListener('click', start);
  ui.cancel.addEventListener('click', () => job?.abort());
  ui.close.addEventListener('click', () => dialog.close());
  document.getElementById('btnImportSheet').addEventListener('click', () => { renderLibrary(); dialog.showModal(); });

  // 启动时恢复已保存的乐谱
  window.addEventListener('DOMContentLoaded', async () => {
    try {
      const records = await store.all();
      records.sort((a, b) => a.createdAt - b.createdAt).forEach(record => {
        try { addSong(record); } catch (error) { console.warn('无法恢复乐谱', record.title, error); }
      });
      if (records.length) renderSongSelector();
    } catch (error) {
      console.warn('无法读取已保存的乐谱', error);
    }
  });
})();
