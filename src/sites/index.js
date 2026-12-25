import * as twkan from './twkan.js';
import * as wfxs from './wfxs.js';
import * as novellunar from './novellunar.js';
import * as shuba69 from './shuba69.js';
import * as shuba69tw from './shuba69tw.js';
import * as novel543 from './novel543.js';
import * as biquge from './biquge.js';
import * as ixdzs from './ixdzs.js';
import * as uukanshu from './uukanshu.js';
import * as shuku52 from './shuku52.js';
import * as jpxs123 from './jpxs123.js';
import * as novelscomtw from './novelscomtw.js';
import * as sto9 from './sto9.js';
import { suduguu, sudugu520, deqixs } from './sudugu.js';
import * as sto68 from './sto68.js';
import * as generic from './generic.js';
import * as novelupdates from './novelupdates.js';

export const adapters = [twkan, wfxs, novellunar, shuba69, novel543, biquge, ixdzs, uukanshu, shuku52, jpxs123, novelscomtw, sto9, shuba69tw, suduguu, sudugu520, deqixs, sto68];

export const adapterFor = (url) => {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  return adapters.find((a) => a.match(u) && a.bookId(u)) || null;
};

export const adapterByName = (name) => [...adapters, generic, novelupdates].find((a) => a.name === name) || null;

// Page jobs take any http(s) URL. A known host keeps its site's settings
// (timeouts, challenge waits) and shows under its name in the stats.
export const adapterForPage = (url) => {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  return adapters.find((a) => a.match(u)) || generic;
};
