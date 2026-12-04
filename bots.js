// Minehut keeper bots for bosscitybd.minehut.gg (Paper 26.3, offline mode).
// Render deployment bundle: the bots speak Minecraft 1.21.11 and connect to
// a LOCAL ViaProxy (127.0.0.1:25568, started by start.sh) which translates
// their protocol up to 26.3 on the way out to Minehut. Their job: keep the
// free server populated 24/7 so it never hibernates, welcome players, guard
// them from mobs, and make the city feel alive.
//
// Bots (human names only, per owner): Nabil (spawn guide, !help / !rules),
// Rasel (head police officer, guard duty), Imran + Sabbir (assistant
// officers, patrol + guard duty), Rahim + Karim (citizen patrol with
// survival self-defense). The owner (DON_GAMER / ADMIN_NILOY) is the
// city's Prime Minister; his word outranks everything.
// If AuthMe is active on the server, each bot registers/logs in with the
// bot-only password from the BOT_PASSWORD environment variable (set in the
// Render dashboard). The password is never hard-coded or committed.
try { require('dotenv').config(); } catch (e) { /* dotenv is optional: used for local PC runs with a .env file; Render uses real env vars */ }
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const PROXY_HOST = process.env.VIAPROXY_HOST || '127.0.0.1';
const PROXY_PORT = parseInt(process.env.VIAPROXY_PORT || '25568', 10);
const DIRECT = process.env.BOT_DIRECT === '1';
const SERVER_HOST = process.env.SERVER_HOST || 'bosscitybd.aternos.me';
const SERVER_PORT = parseInt(process.env.SERVER_PORT || '16330', 10);
const HOST = DIRECT ? SERVER_HOST : PROXY_HOST;
const PORT = DIRECT ? SERVER_PORT : PROXY_PORT;
const VERSION = process.env.BOT_VERSION || (DIRECT ? '1.21.1' : '1.21.11');
const LIGHT = process.env.BOT_LIGHT === '1';
const ALL_BOT_NAMES = ['Nabil', 'Rasel', 'Imran', 'Sabbir', 'Rahim', 'Karim'];
const BOT_NAMES = process.env.BOT_ONLY
  ? process.env.BOT_ONLY.split(',').map((s) => s.trim()).filter((n) => ALL_BOT_NAMES.includes(n))
  : ALL_BOT_NAMES;
const PM_NAMES = new Set(['DON_GAMER', 'ADMIN_NILOY']);
const BOT_SET = new Set(BOT_NAMES);
const ALL_SET = new Set(ALL_BOT_NAMES);

// ---------------- Account safety / anti-ban gate (owner order 2026-12-04) --
// Replaces the old "bots online 24/7" rule, which the owner cancelled over
// Aternos ban risk. Rules:
//  1) Presence gate: bots stay connected ONLY while at least one REAL player
//     (not one of the six bots) is in the server. When the last real player
//     leaves, every bot quits within ~10-15 s. A supervisor pings the server
//     status every 25 s; when the server is online with a real player in it
//     (no bot connected yet, so the count cannot be bots), the gate opens and
//     bots join with the normal stagger.
//  2) Sentinel rule: while the boss (ADMIN_NILOY / DON_GAMER) is offline but
//     other real players are in, only ONE bot (hourly rotating sentinel)
//     stays online.
//  3) Shift rotation: each bot takes a 20 min rest once per ~4 h cycle,
//     staggered by bot index, so no bot is online 24 h straight.
//  4) Quiet hours: 03:00-06:00 Asia/Dhaka every night - all bots off and the
//     server is allowed to shut down naturally.
//  5) Lag guard: if the client-visible tick rate collapses, heavy actions
//     (builds / cleanup) pause until it recovers.
// SAFETY_GATE=0 in env disables the gate for a controlled test session only.
const SAFETY_OFF = process.env.SAFETY_GATE === '0';
const SAFETY = { gateOpen: false, bossOnline: false, emptySince: 0, pingBusy: false };
const LIVE_BOTS = {};
let LAG_PAUSE = false;
let mcPing = null;
try { mcPing = require('minecraft-protocol'); } catch (e) { log('SAFETY: minecraft-protocol unavailable - presence gate cannot ping, gate stays shut'); }
function dhakaHour() {
  try { return parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', hour12: false }).format(new Date()), 10); } catch (e) { return -1; }
}
function inQuietHours() { const h = dhakaHour(); return h >= 3 && h < 6; }
function botResting(name) {
  const idx = ALL_BOT_NAMES.indexOf(name);
  if (idx < 0) return false;
  const cycle = 4 * 3600 * 1000, rest = 20 * 60 * 1000;
  return ((Date.now() + idx * 40 * 60 * 1000) % cycle) < rest;
}
function sentinelAt(hourOffset) {
  const h = Math.floor(Date.now() / 3600000) + (hourOffset || 0);
  for (let k = 0; k < ALL_BOT_NAMES.length; k++) {
    const n = ALL_BOT_NAMES[(h + k) % ALL_BOT_NAMES.length];
    if (!botResting(n)) return n;
  }
  return ALL_BOT_NAMES[h % ALL_BOT_NAMES.length];
}
function sentinelName() { return sentinelAt(0); }
// Patch 27 - sentinel handover overlap: the incoming sentinel may pre-join
// during the last 60 s of the hour, and the outgoing sentinel stays up to
// 120 s into the new hour until the incoming one is actually live, so bot
// coverage never drops to zero at a shift change.
function sentinelAllowed(name) {
  if (name === sentinelName()) return true;
  const intoHour = Date.now() % 3600000;
  if (intoHour >= 3540000 && name === sentinelAt(1)) return true;
  if (intoHour <= 120000 && name === sentinelAt(-1) && !LIVE_BOTS[sentinelName()]) return true;
  return false;
}
function botAllowedOnline(name) {
  if (SAFETY_OFF) return true;
  if (botResting(name)) return false;
  // Patch 28 - KEEPER mode (owner order 2026-12-04 22:22 - "never let the
  // server sleep" - supersedes the 16:55 presence-gate/quiet-hours rules):
  // while no real player is in, or during quiet hours, ONE rotating keeper
  // bot (hourly rotation, overlap handover, never a resting bot) stays
  // inside so Aternos never sees an empty server and never auto-stops it.
  // When real players are in: boss in -> all six; boss out -> sentinel only.
  if (inQuietHours() || !SAFETY.gateOpen) return sentinelAllowed(name);
  if (!SAFETY.bossOnline && !sentinelAllowed(name)) return false;
  return true;
}
function safetyBlockReason(name) {
  if (inQuietHours()) return 'quiet hours - keeper only (' + sentinelName() + ')';
  if (!SAFETY.gateOpen) return 'no real player in server - keeper only (' + sentinelName() + ')';
  if (botResting(name)) return 'shift rotation rest';
  if (!SAFETY.bossOnline && name !== sentinelName()) return 'boss offline - sentinel only (' + sentinelName() + ')';
  return 'allowed';
}

const BOT_PASSWORD = process.env.BOT_PASSWORD || null;
if (!BOT_PASSWORD) {
  console.log('WARNING: BOT_PASSWORD env var not set; AuthMe login will be skipped.');
}

// Each bot's home point (go-home routine at in-game night).
const HOMES = {
  Nabil: [2, 75, 116],      // welcome hall by the spawn plaza (his post)
  Rasel: [-40, 75, 124],   // police quarters near the watch tower
  Imran: [-36, 75, 128],
  Sabbir: [-34, 75, 118],
  Rahim: [30, 75, 140],
  Karim: [-24, 75, 148],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(...a) { console.log(new Date().toISOString(), ...a); }
function isNight(bot) {
  if (!bot.time || typeof bot.time.timeOfDay !== 'number') return false;
  const t = bot.time.timeOfDay;
  return t > 13000 && t < 23000;
}

// City patrol route (absolute coords; the Minehut world is the Boss City map).
const ROUTE = [
  [0, 75, 112], [10, 75, 104], [30, 75, 92], [40, 75, 84],
  [30, 75, 110], [40, 75, 132], [48, 75, 148], [24, 75, 156],
  [0, 75, 148], [-24, 75, 152], [-40, 75, 140],
  [-40, 75, 112], [-24, 75, 96], [-8, 75, 80], [0, 75, 88],
];
const POLICE_PATROL = [
  [0, 75, 112], [20, 75, 100], [36, 75, 84], [16, 75, 108],
  [-16, 75, 100], [-30, 75, 112], [-8, 75, 128], [12, 75, 140],
];
const HOSTILES = new Set(['zombie', 'zombie_villager', 'husk', 'drowned',
  'skeleton', 'stray', 'wither_skeleton', 'creeper', 'spider', 'cave_spider',
  'witch', 'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator',
  'ravager', 'silverfish', 'blaze', 'ghast', 'piglin_brute', 'hoglin', 'zoglin']);
let Vec3 = null;
try { Vec3 = require('vec3').Vec3; } catch (e) { /* vec3 ships with mineflayer; guard anyway */ }

// Role map (owner's assignment, 2026-12-04): Rasel + Karim = police,
// Imran = builder, Sabbir + Rahim + Nabil = citizens.
const ROLE_OF = {
  Rasel: 'police', Karim: 'police', Imran: 'builder',
  Sabbir: 'citizen', Rahim: 'citizen', Nabil: 'citizen',
};

// One-time server setup that Rasel (once the owner OPs him in-game) sends
// from chat, ~1.5 s apart, until LuckPerms confirms. The two creategroup
// lines make the sequence self-sufficient; every command is idempotent.
const SETUP_COMMANDS = [
  '/lp creategroup police',
  '/lp creategroup citizen',
  '/lp user Rasel parent set police',
  '/lp user Karim parent set police',
  '/lp user Imran parent set citizen',
  '/lp user Sabbir parent set citizen',
  '/lp user Rahim parent set citizen',
  '/lp user Nabil parent set citizen',
  '/gamemode creative Imran',
  '/lp user Imran permission set worldguard.region.bypass.* true',
  '/give Rasel iron_sword',
  '/give Karim iron_sword',
  '/gamemode adventure Karim',
  '/gamemode adventure Rasel',
  '/gamerule mobGriefing false',
  '/gamerule doFireTick false',
  '/gamerule sendCommandFeedback true',
];

// ---------------- Auto-repair / anti-grief (shared, RAM-light) -------------
// One in-memory map for the whole process: every bot watches blockUpdate
// events; a solid block that turns to air inside the protected city radius
// (or anywhere a bot-built structure stands) is queued, and the repair duty
// (Imran first, Rasel as backup) puts it back a few blocks at a time.
// Caps keep memory bounded: max 300 queued repairs, max 400 remembered
// built blocks, max 5 placements per repair cycle, everything try/caught.
const CITY_ANCHOR = { x: -66, y: 66, z: -40 }; // world spawn set by owner
const CITY_PROTECT_RADIUS = 30;
const REPAIR_SUPPRESS = new Map(); // posKey -> timestamp; cleanup digs land here so repair never undoes cleanup
const REMOVE_QUEUE = new Map(); // posKey -> {x,y,z,name,by} stray blocks police want Imran to remove
const REMOVE_BLACKLIST = new Set(); // posKeys that resisted removal - treated as real structures, never touched again this run
const GHOST_COUNT = new Map(); // posKey -> times the builder found air where police reported a block (stale police world view)
const BUILT_BLOCKS = new Map(); // "x,y,z" -> block name (bot-built only)
const REPAIR_QUEUE = new Map(); // "x,y,z" -> {x,y,z,name,tries}
// Iron farm: Imran builds the housing unit, then Rasel (OP) populates it
// with /summon commands. buildStructure fills IRONFARM_SITE with absolute
// {x,y,z} coords once an ironfarm build verifies; populate runs once per
// boot. BOT_CHAT maps a bot name to that instance's queued say() and is
// refreshed on every (re)connect inside createKeeper.
const IRONFARM_SITE = { villager: null, zombie: null };
let ironfarmPopulated = false;
let ironfarmAutoTriggered = false; // IRONFARM_ONCE env gate: at most one auto build per process run
const BOT_CHAT = {}; // bot name -> say()
let repairBusy = false;
let integrityCursor = 0;
function posKey(x, y, z) { return x + ',' + y + ',' + z; }
function queueRepair(x, y, z, blockName, why) {
  if (!blockName || blockName === 'air') return;
  const sup = REPAIR_SUPPRESS.get(posKey(x, y, z));
  if (sup && Date.now() - sup < 120000) return; // cleanup removal, not grief
  if (REPAIR_QUEUE.size >= 300) return;
  const key = posKey(x, y, z);
  if (REPAIR_QUEUE.has(key)) return;
  REPAIR_QUEUE.set(key, { x, y, z, name: blockName, tries: 0 });
  log('Repair', 'queued', blockName, 'at', key, '(' + why + ') queue size', REPAIR_QUEUE.size);
}
function rememberBuilt(x, y, z, blockName) {
  if (BUILT_BLOCKS.size >= 400) {
    const first = BUILT_BLOCKS.keys().next().value;
    if (first) BUILT_BLOCKS.delete(first);
  }
  BUILT_BLOCKS.set(posKey(x, y, z), blockName);
}
function watchForGrief(bot, name) {
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    try {
      if (!oldBlock || !newBlock) return;
      if (newBlock.name !== 'air') return;
      if (!oldBlock.name || oldBlock.name === 'air') return;
      if (oldBlock.boundingBox !== 'block') return;
      const bp = oldBlock.position;
      if (!bp) return;
      const key = posKey(bp.x, bp.y, bp.z);
      const built = BUILT_BLOCKS.get(key);
      const dx = bp.x - CITY_ANCHOR.x;
      const dz = bp.z - CITY_ANCHOR.z;
      const inCity = (dx * dx + dz * dz) <= CITY_PROTECT_RADIUS * CITY_PROTECT_RADIUS
        && bp.y >= 50 && bp.y <= 90;
      if (!built && !inCity) return;
      queueRepair(bp.x, bp.y, bp.z, built || oldBlock.name, built ? 'built structure damaged' : 'city block broken');
    } catch (e) { /* watcher must never crash the bot */ }
  });
}

// Place one block of a given type at an exact position (creative mode).
// Finds a solid neighbour to place against; returns true on success or
// when the right block is already there. Fully try/caught.
async function placeBlockAt(bot, x, y, z, blockName) {
  try {
    if (!Vec3 || !bot.entity) return false;
    if (!bot.game || bot.game.gameMode !== 'creative') return false;
    const targetPos = new Vec3(x, y, z);
    const existing = bot.blockAt(targetPos);
    if (existing && existing.boundingBox === 'block') return existing.name === blockName;
    const itemsByName = bot.registry ? bot.registry.itemsByName
      : require('minecraft-data')(bot.version).itemsByName;
    const mat = itemsByName[blockName] || itemsByName.stone_bricks;
    if (!mat) return false;
    if (bot.__equippedMat !== mat.id) {
      const Item = require('prismarine-item')(bot.version);
      await bot.creative.setInventorySlot(36, new Item(mat.id, 1, 0));
      await sleep(120);
      const held = bot.inventory.slots[36];
      if (held) { try { await bot.equip(held, 'hand'); } catch (e) { /* place anyway */ } }
      bot.__equippedMat = mat.id;
    }
    const faces = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
    for (const [fx, fy, fz] of faces) {
      const ref = bot.blockAt(targetPos.offset(-fx, -fy, -fz));
      if (ref && ref.boundingBox === 'block') {
        await bot.placeBlock(ref, new Vec3(fx, fy, fz));
        return true;
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

async function runRepairCycle(bot, say, name, manual) {
  if (repairBusy || !bot.entity) return 0;
  if (!bot.game || bot.game.gameMode !== 'creative') {
    if (manual) log(name, 'repair skipped: not in creative mode');
    return 0;
  }
  // Periodic integrity sweep of bot-built structures (15 blocks per pass).
  try {
    const keys = Array.from(BUILT_BLOCKS.keys());
    for (let n = 0; n < 15 && keys.length; n++) {
      integrityCursor = (integrityCursor + 1) % keys.length;
      const key = keys[integrityCursor];
      const [bx, by, bz] = key.split(',').map(Number);
      const cur = bot.blockAt(new Vec3(bx, by, bz));
      if (cur && cur.name === 'air') queueRepair(bx, by, bz, BUILT_BLOCKS.get(key), 'integrity check');
    }
  } catch (e) { /* sweep is best-effort */ }
  if (!REPAIR_QUEUE.size) return 0;
  repairBusy = true;
  let fixed = 0;
  try {
    const batch = Array.from(REPAIR_QUEUE.values()).slice(0, 8);
    for (const job of batch) {
      try {
        if (Vec3 && bot.entity.position.distanceTo(new Vec3(job.x, job.y, job.z)) > 4) {
          await walkToward(bot, { x: job.x, z: job.z }, { maxMs: 3000, stopDist: 2.6 });
        }
      } catch (e) { /* walk is best-effort */ }
      const ok = await placeBlockAt(bot, job.x, job.y, job.z, job.name);
      const key = posKey(job.x, job.y, job.z);
      if (ok) { REPAIR_QUEUE.delete(key); fixed++; }
      else {
        job.tries++;
        if (job.tries >= 3) {
          REPAIR_QUEUE.delete(key);
          log(name, 'repair dropped after 3 tries at', key, '- could not place', job.name, '(reach or mode)');
        }
      }
      await sleep(200);
    }
  } catch (e) {
    log(name, 'repair cycle error:', e.message);
  } finally {
    repairBusy = false;
  }
  if (fixed > 0) {
    log(name, 'auto-repaired', fixed, 'block(s); queue left', REPAIR_QUEUE.size);
    if (say) say('Auto-repair: ' + fixed + ' ta block thik kore dilam.');
  }
  return fixed;
}

async function runRemoveCycle(bot, say, name) {
  if (!REMOVE_QUEUE.size || !bot.entity) return 0;
  if (!bot.game || bot.game.gameMode !== 'creative') return 0;
  let removed = 0;
  const bySet = new Set();
  try {
    const batch = Array.from(REMOVE_QUEUE.values()).slice(0, 4);
    for (const job of batch) {
      const key = posKey(job.x, job.y, job.z);
      try {
        REPAIR_SUPPRESS.set(key, Date.now());
        BUILT_BLOCKS.delete(key);
        if (Vec3 && bot.entity.position.distanceTo(new Vec3(job.x, job.y, job.z)) > 4) {
          await walkToward(bot, { x: job.x, z: job.z }, { maxMs: 3000, stopDist: 2.4 });
        }
        let blk = bot.blockAt(new Vec3(job.x, job.y, job.z));
        if (!blk || blk.name === 'air') {
          // Police reported a block here but the builder sees air: a
          // ghost from a stale police world view (missed block-change
          // packet). One sighting can be a race with cleanup, so strike
          // twice, then blacklist the coordinate for good.
          const strikes = (GHOST_COUNT.get(key) || 0) + 1;
          GHOST_COUNT.set(key, strikes);
          if (strikes >= 2) {
            REMOVE_BLACKLIST.add(key);
            log(name, 'remove ghost at', key, '- police see', job.name, 'but builder sees air x' + strikes, '; blacklisted, patrol will stop flagging it');
          } else {
            log(name, 'remove unverified at', key, '- builder sees air (strike 1), will recheck once');
          }
          REMOVE_QUEUE.delete(key);
          continue;
        }
        if (blk.name !== job.name) {
          REMOVE_BLACKLIST.add(key);
          log(name, 'remove skipped at', key, '- world shows', blk.name, 'not', job.name, '(likely real structure); blacklisted');
          REMOVE_QUEUE.delete(key);
          continue;
        }
        GHOST_COUNT.delete(key);
        // Get properly within dig range before trying (straight-line
        // movement often stops short against buildings/terrain).
        if (bot.entity.position.distanceTo(new Vec3(job.x, job.y, job.z)) > 3.4) {
          await walkToward(bot, { x: job.x, z: job.z }, { maxMs: 3500, stopDist: 1.2 });
          blk = bot.blockAt(new Vec3(job.x, job.y, job.z));
        }
        try {
          await Promise.race([
            bot.dig(blk),
            sleep(7000).then(() => { throw new Error('dig timeout'); }),
          ]);
        } catch (digErr) {
          REMOVE_BLACKLIST.add(key);
          log(name, 'remove dig FAILED at', key, '-', digErr.message, '; blacklisted, will not retry');
          REMOVE_QUEUE.delete(key);
          continue;
        }
        await sleep(1200); // let the server confirm the dig before judging
        const after = bot.blockAt(new Vec3(job.x, job.y, job.z));
        if (after && after.name === 'air') {
          removed++;
          bySet.add(job.by);
          log(name, 'removed stray', job.name, 'at', key, '(dispatch by', job.by + ')');
        } else {
          REMOVE_BLACKLIST.add(key);
          log(name, 'remove did NOT stick at', key, '- blacklisted as likely real structure / unreachable, will not touch again');
        }
        REMOVE_QUEUE.delete(key);
      } catch (e) {
        REMOVE_BLACKLIST.add(key);
        log(name, 'remove job error at', key, '-', e.message, '; blacklisted');
        REMOVE_QUEUE.delete(key);
      }
      await sleep(150);
    }
  } catch (e) { log(name, 'remove cycle error:', e.message); }
  if (removed > 0) {
    log(name, 'work order done: removed', removed, 'stray block(s) dispatched by', Array.from(bySet).join(','));
    if (say) say('Dispatch kaj shesh: ' + removed + ' ta ultapalta block shoralam.');
  }
  return removed;
}

function startRepairDuty(bot, say, name) {
  watchForGrief(bot, name);
  bot.on('chat', async (username, message) => {
    try {
      if (!username || ALL_SET.has(username)) return;
      if (!String(message).toLowerCase().includes('!repair')) return;
      // Imran reports; Rasel stays silent when Imran is also online.
      if (name === 'Rasel' && BOT_NAMES.includes('Imran')) return;
      const fixed = await runRepairCycle(bot, say, name, true);
      say(fixed > 0 ? 'Repair shesh!' : (REPAIR_QUEUE.size
        ? 'Repair queue te ' + REPAIR_QUEUE.size + ' ta block ache, ektu por abar try korbo.'
        : 'Kono khoti chokhe poreni, shob thik ache.'));
    } catch (e) { log(name, 'repair command error:', e.message); }
  });
  (async () => {
    while (bot.entity) {
      await sleep(4000);
      if (!bot.entity) break;
      try {
        await runRemoveCycle(bot, say, name);
        await runRepairCycle(bot, null, name, false);
      } catch (e) { /* next cycle */ }
    }
  })();
}

const NIGHT_LINES = [
  'Raat hoye geche, shohor ta ekhon shanto.',
  'Raat e patrol cholche, amra nirapod.',
  'Tara gula aj khub sundor dekha jacche.',
];
const ALERT_LINES = [
  'Sabdhan! Kachhe shotru mob ache!',
  'Police! Ekhane zombie dekha jacche!',
  'Nirapod jaygay sore jao, police asche!',
  'Voy nei, Rasel ar Karim patrol e ache!',
];
const LINES = [
  'Boss City ta kintu darun hoyeche!',
  'Keu market e jaccho naki?',
  'Aj weather ta khub sundor.',
  'Tower er upor theke view ta osthir!',
  'Park e ektu hatahati kori.',
  'Assalamu alaikum!',
  'Ei city te thakte khub valo lage.',
  'Hospital ar school o hoye geche dekhlam.',
  'Metro tunnel diye base e jawa jay!',
  'Keu cha khabe naki?',
];
const RULES = [
  'Boss City er Ain:',
  '1. City er block vangchur = Jail (1st 60s, 2nd 120s, 3rd+ 300s)',
  '2. Onno player ke mara/aghat = Jail',
  '3. Onner ghore ondhikar probesh/churi = Warning, tarpor Jail',
  '4. Zombie/monster theke Police o Guard tomader protect korbe',
  '5. Register kore khelte hobe; City er Prodhan Montri (Prime Minister) Boss (ADMIN_NILOY/DON_GAMER) — tar kothai shesh kotha',
];

// ---------------- LLM chat brain (free API, env-configured) ----------------
// Bots stay silent unless a player names them in chat (e.g. "Rasel ...") or
// uses the !ai prefix. A bare "!ai ..." with no bot named goes to Nabil (the
// guide). Only the addressed bot replies. Per-bot cooldown 12 s; each LLM
// call times out at 7 s. No key / HTTP 429 / timeout / any error -> the bot
// says a role fallback line instead. It never crashes the bot.
// Config: LLM_API_KEY (required), LLM_MODEL, LLM_API_URL — all env vars.
// Default endpoint is Google Gemini's OpenAI-compatible API (free tier).
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_MODELS = process.env.LLM_MODEL
  ? [process.env.LLM_MODEL]
  : ['gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];
let llmModelOk = null;
const LLM_API_URL = process.env.LLM_API_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const LLM_COOLDOWN_MS = 12000;
const LLM_TIMEOUT_MS = 7000;
if (!LLM_API_KEY) {
  console.log('NOTE: LLM_API_KEY not set; bots will answer with fallback lines only.');
}

// Personas per the owner's role assignment (2026-12-04): Rasel + Karim are
// patrol/security (police), Imran is the builder, Sabbir + Rahim + Nabil are
// citizens. Replies: same language as the player, max 2 short sentences.
const PERSONAS = {
  Rasel: { role: 'police', prompt: 'You are Rasel, the police commander and tactical lead of Boss City, a Minecraft city. You speak in a commanding, fast, action-oriented style (short tactical lines like a field commander), and you are protective of the players. Reply in the same language the player used (Bangla, Roman Bangla or English), in at most 2 short sentences. Stay in character; never mention that you are an AI.' },
  Karim: { role: 'police', prompt: 'You are Karim, a brave rapid-response police unit patrolling Boss City, a Minecraft city. You are dutiful, alert and brief, always combat-ready. Reply in the same language the player used (Bangla, Roman Bangla or English), in at most 2 short sentences. Stay in character; never mention that you are an AI.' },
  Imran: { role: 'builder', prompt: 'You are Imran, the practical engineer and builder of Boss City, a Minecraft city. You talk about farms, builds, redstone and resources like a working engineer, and you love construction. Reply in the same language the player used (Bangla, Roman Bangla or English), in at most 2 short sentences. Stay in character; never mention that you are an AI.' },
  Sabbir: { role: 'citizen', prompt: 'You are Sabbir, a friendly citizen of Boss City, a Minecraft city. You chat warmly and role-play daily city life. Reply in the same language the player used (Bangla, Roman Bangla or English), in at most 2 short sentences. Stay in character; never mention that you are an AI.' },
  Rahim: { role: 'citizen', prompt: 'You are Rahim, a friendly citizen of Boss City, a Minecraft city. You chat warmly and role-play daily city life. Reply in the same language the player used (Bangla, Roman Bangla or English), in at most 2 short sentences. Stay in character; never mention that you are an AI.' },
  Nabil: { role: 'citizen', prompt: 'You are Nabil, the cheerful, witty guide of Boss City, a Minecraft city. You welcome every new player warmly, joke lightly, and love showing people around the city and the bunker. Reply in the same language the player used (Bangla, Roman Bangla or English), in at most 2 short sentences. Stay in character; never mention that you are an AI.' },
};
const FALLBACK_LINES = {
  police: [
    'Duty te achi, elaka nirapod ache.',
    'Kono somossa hole amake bolo, ami dekhchi.',
    'Shohorer nirapotta amader dayitto.',
  ],
  builder: [
    'Ekta notun building er kaj cholche ekhon.',
    'Block ar design niye vabchi, darun kichu hobe!',
    'Kono ghor banate chaile amake bolo.',
  ],
  citizen: [
    'Valo achi! Shohor ta ghure dekho.',
    'Aj Boss City te weather ta darun.',
    'Khelte ashar jonno dhonnobad!',
  ],
};
function pickFallback(botName) {
  const role = (PERSONAS[botName] && PERSONAS[botName].role) || 'citizen';
  const lines = FALLBACK_LINES[role];
  return lines[Math.floor(Math.random() * lines.length)];
}

async function askLLM(botName, fromUser, question) {
  if (!LLM_API_KEY) return null;
  const modelsToTry = llmModelOk ? [llmModelOk] : LLM_MODELS;
  for (const model of modelsToTry) {
    const out = await askLLMOnce(botName, fromUser, question, model);
    if (out !== undefined) return out; // answer string, or null for non-model failures
  }
  return null;
}

// Returns a string on success, null on a non-model failure (rate limit,
// network, bad key), and undefined ONLY on a model-availability 404 so
// the caller tries the next candidate model.
async function askLLMOnce(botName, fromUser, question, model) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  try {
    const res = await fetch(LLM_API_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: PERSONAS[botName].prompt },
          { role: 'user', content: `${fromUser}: ${question}` },
        ],
        max_tokens: 90,
        temperature: 0.7,
      }),
    });
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).replace(/\s+/g, ' ').slice(0, 400); } catch (e) { /* ignore */ }
      log(botName, 'LLM http', res.status, 'model', model, body);
      if (res.status === 404) return undefined; // model unavailable -> try next
      return null;
    }
    if (!llmModelOk) {
      llmModelOk = model;
      log(botName, 'LLM model OK:', model);
    }
    const data = await res.json();
    let text = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : null;
    if (!text) return null;
    text = String(text).replace(/\s+/g, ' ').trim();
    const sentences = text.match(/[^.!?]+[.!?]+["']?/g);
    if (sentences && sentences.length > 2) text = sentences.slice(0, 2).join(' ').trim();
    if (text.length > 200) text = text.slice(0, 200);
    return text || null;
  } catch (e) {
    log(botName, 'LLM error:', e.name === 'AbortError' ? 'timeout' : e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Generic bot wrapper: connection, chat queue (450ms), AuthMe handling,
// reconnect with backoff. Behavior is attached by the role functions.
function createKeeper(name, onSpawn) {
  let backoff = 60000;
  let throttled = false; // Patch 31 - Aternos connection-throttle awareness
  let reconnectTimer = null;
  let stopped = false;

  function start() {
    if (stopped) return;
    if (!botAllowedOnline(name)) { reconnectTimer = setTimeout(start, 15000); return; }
    log(name, 'connecting to', `${HOST}:${PORT}`, 'version', VERSION, DIRECT ? '(direct)' : '(via ViaProxy)');
    const bot = mineflayer.createBot({
      host: HOST, port: PORT, username: name,
      auth: 'offline', version: VERSION,
    });
    LIVE_BOTS[name] = bot;
    // Lag guard: count client physics ticks; a healthy server gives ~200
    // per 10 s. Far fewer means the server is lagging - pause heavy work.
    let tickCount = 0;
    bot.on('physicsTick', () => { tickCount++; });
    const tickTimer = setInterval(() => {
      if (tickCount > 0 && tickCount < 130 && !LAG_PAUSE) { LAG_PAUSE = true; log(name, 'lag guard ON: only', tickCount, 'ticks in 10s - heavy actions paused'); }
      else if (tickCount >= 180 && LAG_PAUSE) { LAG_PAUSE = false; log(name, 'lag guard OFF: tick rate recovered (', tickCount, '/10s )'); }
      tickCount = 0;
    }, 10000);
    if (!LIGHT) bot.loadPlugin(pathfinder);

    // --- spawn watchdog: if no spawn within 30 s, force a fresh retry ---
    const spawnTimer = setTimeout(() => {
      log(name, 'spawn timeout (30 s), forcing reconnect');
      backoff = 60000;
      try { bot.end(); } catch (e) { /* already closed */ }
    }, 30000);

    // --- chat queue, drained every 450ms ---
    const queue = [];
    const drainer = setInterval(() => {
      if (queue.length && bot.entity) {
        const m = queue.shift();
        try { bot.chat(m); } catch (e) { /* socket closing */ }
      }
    }, 450);
    const say = (m) => queue.push(m);
    BOT_CHAT[name] = say; // let other bots (e.g. Rasel for ironfarm populate) speak via the live instance

    // --- AuthMe handling (works whether or not AuthMe is installed) ---
    let authActionDone = false;
    bot.on('message', (jsonMsg) => {
      if (!BOT_PASSWORD || authActionDone) return;
      const text = jsonMsg.toString();
      if (/\/register/i.test(text) && /(register|password)/i.test(text) && !/logged in|registered/i.test(text)) {
        // Only register when the message is a prompt, not a success notice.
        if (/please|use|\/register <|register with/i.test(text)) {
          authActionDone = true;
          log(name, 'AuthMe register prompt seen; registering');
          say(`/register ${BOT_PASSWORD} ${BOT_PASSWORD}`);
        }
      } else if (/\/login/i.test(text) && /please|use|login with/i.test(text)) {
        authActionDone = true;
        log(name, 'AuthMe login prompt seen; logging in');
        say(`/login ${BOT_PASSWORD}`);
      }
    });

    startOrderHandler(bot, say, name);

    // --- LLM brain: reply ONLY when this bot is named, or via !ai ---
    let llmLastReply = 0;
    let llmBusy = false;
    bot.on('chat', async (username, message) => {
      try {
        if (!username || username === name || ALL_SET.has(username)) return;
        const raw = String(message || '').trim();
        if (!raw) return;
        const lower = raw.toLowerCase();
        if (lower.includes('!build') || lower.includes('!repair') || lower.includes('!setup')) return; // commands are not conversation
        const namedBot = ALL_BOT_NAMES.find((n) => lower.includes(n.toLowerCase()));
        const aiCmd = lower.startsWith('!ai');
        if (namedBot && namedBot !== name) return; // another bot was addressed
        if (!namedBot && !aiCmd) return; // not addressed to anyone
        if (!namedBot && aiCmd && name !== 'Nabil') return; // bare !ai -> guide only
        const now = Date.now();
        if (llmBusy || now - llmLastReply < LLM_COOLDOWN_MS) return;
        llmBusy = true;
        llmLastReply = now;
        let question = raw.replace(/^!ai\s*/i, '');
        if (namedBot) question = question.replace(new RegExp(namedBot, 'ig'), '');
        question = question.replace(/^[\s,:;-]+/, '').trim().slice(0, 300);
        if (!question) question = raw.slice(0, 300);
        const answer = await askLLM(name, username, question);
        if (answer) {
          say(answer);
        } else {
          let fb = pickFallback(name);
          for (let tries = 0; tries < 3 && fb === bot.__lastFallback; tries++) fb = pickFallback(name);
          bot.__lastFallback = fb;
          say(fb);
        }
      } catch (e) {
        log(name, 'LLM handler error:', e.message);
      } finally {
        llmBusy = false;
      }
    });

    bot.__botName = name;
    bot.once('spawn', () => {
      clearTimeout(spawnTimer);
      backoff = 60000; // reset on success
      log(name, 'SPAWN OK at', bot.entity.position.toString());
      // Aternos parks connecting players in a tiny lobby world at about
      // (1000.5, 53, 1000.5) while the real server is offline. Never stay
      // there: drop the connection and let the reconnect backoff retry
      // until the real server is up.
      const p = bot.entity.position;
      if (Math.abs(p.x - 1000.5) < 3 && Math.abs(p.z - 1000.5) < 3 && Math.abs(p.y - 53) < 6) {
        log(name, 'landed in Aternos lobby (server offline) - forcing reconnect');
        setTimeout(() => { try { bot.end(); } catch (e) { /* already closed */ } }, 3000);
        return;
      }
      try {
        const started = onSpawn(bot, say);
        const running = typeof started === 'function' ? started() : started;
        Promise.resolve(running).catch((e) => log(name, 'behavior error:', e.message));
      } catch (e) {
        log(name, 'behavior error:', e.message);
      }
    });
    bot.on('login', () => log(name, 'LOGIN OK'));
    bot.on('message', (msg) => { try { const t = msg.toString(); if (process.env.MSG_CAPTURE === '1') { log(name, 'msg:', t.slice(0, 200)); return; } if (/TPS from|Filled|Summoned|NPC|Changed the block|weapon|Weapon|AK-47|region|Region|permission|Set .* to true/i.test(t)) log(name, 'server msg:', t.slice(0, 220)); } catch (e) { /* ignore */ } });
    bot.on('kicked', (r) => {
      let s;
      try { s = JSON.stringify(r); } catch (e) { s = String(r); }
      log(name, 'kicked (full reason):', s);
      if (/throttl/i.test(s)) { throttled = true; log(name, 'throttle kick noted - next reconnect will wait 150s+'); }
    });
    bot.on('error', (e) => log(name, 'error:', e.message));
    bot.on('end', (reason) => {
      clearTimeout(spawnTimer);
      clearInterval(drainer);
      clearInterval(tickTimer);
      if (LIVE_BOTS[name] === bot) delete LIVE_BOTS[name];
      if (stopped) return;
      let delay = backoff;
      if (throttled) { delay = 150000 + Math.floor(Math.random() * 25000); throttled = false; log(name, 'throttle backoff applied:', Math.round(delay / 1000), 's'); }
      else { delay = backoff + Math.floor(Math.random() * 15000); }
      log(name, 'disconnected (', String(reason), '), reconnecting in', Math.round(delay / 1000), 's');
      reconnectTimer = setTimeout(start, delay);
      backoff = Math.min(backoff * 1.6, 120000);
    });
  }

  start();
  return { stop() { stopped = true; if (reconnectTimer) clearTimeout(reconnectTimer); } };
}

function makeMovements(bot) {
  const movements = new Movements(bot);
  movements.canDig = false;
  movements.allowParkour = false;
  bot.pathfinder.setMovements(movements);
  return movements;
}

function goHome(bot, name) {
  const h = HOMES[name];
  if (!h) return;
  try { bot.pathfinder.setGoal(new goals.GoalNear(h[0], h[1], h[2], 1.5)); } catch (e) {}
}

// ---------------- Nabil (guide) ----------------
function guideBehavior(bot, say) {
  return async () => {
    await sleep(2500);
    say('Ami Nabil. Boss City te shagotom! Command dekhte !help, ain dekhte !rules lekho.');
    bot.on('playerJoined', (player) => {
      if (BOT_SET.has(player.username)) return;
      if (PM_NAMES.has(player.username)) {
        say(`Shagotom, Prodhan Montri ${player.username}! Apnar city apnar opekkhay chilo.`);
        return;
      }
      say(`Shagotom ${player.username}! Boss City te enjoy koro! Command dekhte !help lekho.`);
    });
    bot.on('chat', (username, message) => {
      if (BOT_SET.has(username)) return;
      const m = message.trim().toLowerCase();
      if (m === '!help') {
        say('Commands: !help !rules — Police team (Rasel, Imran, Sabbir) tomader mob theke protect korbe. Register kore khelo!');
      } else if (m === '!rules') {
        RULES.forEach((line) => say(line));
      }
    });
    // Idle life: look around slowly so it does not look frozen.
    while (bot.entity) {
      const t = bot.entity.position.offset((Math.random() - 0.5) * 12, 1.6, (Math.random() - 0.5) * 12);
      bot.lookAt(t).catch(() => {});
      await sleep(6000 + Math.random() * 6000);
    }
  };
}

// ---------------- Police (Rasel = head officer; Imran, Sabbir = assistants) ----------------
function policeBehavior(name, isHead) {
  return (bot, say) => async () => {
    makeMovements(bot);
    await sleep(2000);
    say(`/give ${name} netherite_sword`); // works only if OP; harmless otherwise
    await sleep(1000);
    say(isHead ? 'Rasel duty te! Ami head officer. Boss City te sobai nirapod!'
               : `${name} duty te! Police team er assistant officer.`);
    let guarding = false;
    let guardTargetId = null;

    const guardLoop = async () => {
      while (bot.entity) {
        await sleep(1000);
        try {
          const humans = Object.values(bot.players)
            .filter((p) => p && p.entity && !BOT_SET.has(p.username));
          let target = null;
          let targetPlayer = null;
          let best = 15;
          for (const h of humans) {
            for (const e of Object.values(bot.entities)) {
              if (!e || !e.position || !HOSTILES.has(e.name)) continue;
              const d = e.position.distanceTo(h.entity.position);
              if (d < best) { best = d; target = e; targetPlayer = h; }
            }
          }
          if (!target) {
            if (guarding) { guarding = false; guardTargetId = null; try { bot.pathfinder.setGoal(null); } catch (e) {} }
            continue;
          }
          guarding = true;
          if (guardTargetId !== target.id) {
            guardTargetId = target.id;
            say(`Police protection! ${targetPlayer.username}, sabdhan! ${target.name} asche, ami dekhchi!`);
            const sword = bot.inventory.items().find((it) => it.name.includes('sword'));
            if (sword) { try { await bot.equip(sword, 'hand'); } catch (e) {} }
          }
          const dist = bot.entity.position.distanceTo(target.position);
          if (dist > 3.2) {
            try { bot.pathfinder.setGoal(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 1)); } catch (e) {}
          } else {
            try { bot.pathfinder.setGoal(null); } catch (e) {}
            try {
              await bot.lookAt(target.position.offset(0, (target.height || 1) * 0.7, 0), true);
              bot.attack(target);
            } catch (e) {}
          }
        } catch (e) { /* next tick retries */ }
      }
    };
    guardLoop().catch((e) => log(name, 'guard loop error:', e.message));

    let i = isHead ? 0 : (name === 'Imran' ? 3 : 5);
    while (bot.entity) {
      if (!guarding && isNight(bot)) {
        // Go-home routine: officers return to the police quarters at night.
        goHome(bot, name);
        await sleep(20000);
        continue;
      }
      if (!guarding) {
        const [x, y, z] = POLICE_PATROL[i % POLICE_PATROL.length];
        i++;
        try { bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 1.5)); } catch (e) {}
      }
      await sleep(16000);
    }
  };
}

// ---------------- Citizens (Rahim, Karim) ----------------
function citizenBehavior(name, offset) {
  return (bot, say) => async () => {
    makeMovements(bot);
    await sleep(1500 + offset * 800);

    // Self-defense: if health drops, fight the nearest mob/player attacker.
    let fighting = false;
    let lastHealth = 20;
    bot.on('health', () => {
      const h = bot.health;
      if (h < lastHealth && !fighting && bot.entity) {
        fighting = true;
        fightBack().catch(() => {}).finally(() => { fighting = false; });
      }
      lastHealth = h;
    });
    bot.on('death', () => {
      log(name, 'died; respawning');
      setTimeout(() => { try { bot.respawn(); } catch (e) {} }, 2000);
    });

    async function fightBack() {
      const sword = bot.inventory.items().find((it) => it.name.includes('sword'));
      if (sword) { try { await bot.equip(sword, 'hand'); } catch (e) {} }
      const started = Date.now();
      while (bot.entity && Date.now() - started < 30000) {
        let target = null;
        let best = 7;
        for (const e of Object.values(bot.entities)) {
          if (!e || !e.position || e === bot.entity) continue;
          if (e.type !== 'mob' && e.type !== 'player') continue;
          if (e.username && BOT_SET.has(e.username)) continue;
          const d = e.position.distanceTo(bot.entity.position);
          if (d < best) { best = d; target = e; }
        }
        if (!target) break;
        try {
          if (best > 2.8) {
            bot.pathfinder.setGoal(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 1));
          } else {
            bot.pathfinder.setGoal(null);
            await bot.lookAt(target.position.offset(0, (target.height || 1) * 0.7, 0), true);
            bot.attack(target);
          }
        } catch (e) {}
        await sleep(450);
      }
      try { bot.pathfinder.setGoal(null); } catch (e) {}
    }

    let idx = offset % ROUTE.length;
    let stuckChecks = 0;
    while (bot.entity) {
      if (!fighting && isNight(bot)) {
        // Go-home routine: citizens head home at in-game night.
        goHome(bot, name);
        await sleep(20000);
        continue;
      }
      if (!fighting) {
        const [x, y, z] = ROUTE[idx % ROUTE.length];
        idx++;
        try { bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 1.5)); } catch (e) {}
        const waitMs = 14000 + Math.random() * 8000;
        const startPos = bot.entity.position.clone();
        await sleep(waitMs);
        if (!bot.entity) break;
        const moved = bot.entity.position.distanceTo(startPos);
        if (moved < 2) {
          stuckChecks++;
          if (stuckChecks >= 3) {
            // Hop to the next waypoint area by walking goal reset; without OP
            // we cannot teleport, so just pick a fresh target.
            idx += 2;
            stuckChecks = 0;
          }
        } else {
          stuckChecks = 0;
        }
        try { bot.pathfinder.setGoal(null); } catch (e) {}
        const lookTarget = bot.entity.position.offset(
          (Math.random() - 0.5) * 10, 1.6, (Math.random() - 0.5) * 10);
        bot.lookAt(lookTarget).catch(() => {});
        await sleep(2500 + Math.random() * 3500);
        if (Math.random() < 0.25) {
          say(LINES[Math.floor(Math.random() * LINES.length)]);
        }
      } else {
        await sleep(2000);
      }
    }
  };
}

// ---------------- Light idle behavior (test mode: no pathfinder) ----------------
function idleBehavior(name) {
  return (bot, say) => async () => {
    say(`${name} duty te achi.`);
    while (bot.entity) {
      const t = bot.entity.position.offset((Math.random() - 0.5) * 10, 1.6, (Math.random() - 0.5) * 10);
      bot.lookAt(t).catch(() => {});
      await sleep(5000 + Math.random() * 5000);
    }
  };
}

// ---------------- Light alive behaviors (no pathfinder; 512 MB safe) -------
// Shared micro-movement: short control-state walks + look changes every
// 10-20 s so nobody looks frozen. Role extras: police fight nearby hostiles
// and come when called; the builder builds on !build; citizens wander and
// glance at players. LLM/fallback replies live in createKeeper's chat hook.
function clearControls(bot) {
  try {
    bot.setControlState('forward', false);
    bot.setControlState('jump', false);
    bot.setControlState('sprint', false);
  } catch (e) { /* closing */ }
}

async function walkToward(bot, target, opts) {
  const maxMs = (opts && opts.maxMs) || 3000;
  const stopDist = (opts && opts.stopDist) || 2.2;
  const started = Date.now();
  const startPos = bot.entity ? bot.entity.position.clone() : null;
  let lastGlance = Date.now();
  try {
    while (bot.entity && Date.now() - started < maxMs) {
      const pos = bot.entity.position;
      const d = Math.hypot(target.x - pos.x, target.z - pos.z);
      if (d <= stopDist) break;
      // Human touch: every ~1.5-3 s, briefly pause and glance to the side
      // (at a nearby player if one is around, else a random nearby point).
      if (Date.now() - lastGlance > 1500 + Math.random() * 1500 && Math.random() < 0.5) {
        lastGlance = Date.now();
        bot.setControlState('forward', false);
        let glance = pos.offset((Math.random() - 0.5) * 14, 1.5, (Math.random() - 0.5) * 14);
        try {
          const near = Object.values(bot.players).find((pl) => pl && pl.entity && !ALL_SET.has(pl.username));
          if (near && Math.random() < 0.6) glance = near.entity.position.offset(0, 1.6, 0);
        } catch (e) { /* keep random glance */ }
        await bot.lookAt(glance).catch(() => {});
        await sleep(300 + Math.random() * 400);
        if (!bot.entity) break;
      }
      const pos2 = bot.entity.position;
      await bot.lookAt(pos2.offset(target.x - pos2.x, 1.4, target.z - pos2.z)).catch(() => {});
      bot.setControlState('forward', true);
      if (Math.random() < 0.06) bot.setControlState('jump', true);
      await sleep(120);
      bot.setControlState('jump', false);
    }
  } catch (e) { /* entity gone */ } finally {
    clearControls(bot);
    // Stuck detection: barely moved although the target was far -> log it,
    // so a stuck bot is visible in the logs instead of silently frozen.
    try {
      if (startPos && bot.entity) {
        const moved = bot.entity.position.distanceTo(startPos);
        const remain = Math.hypot(target.x - bot.entity.position.x, target.z - bot.entity.position.z);
        if (moved < 1 && remain > stopDist + 1) {
          log(bot.__botName || 'bot', 'movement stuck: moved', moved.toFixed(1), 'of', Math.round(remain + moved), 'blocks toward', Math.round(target.x) + ',' + Math.round(target.z));
        }
      }
    } catch (e) { /* logging only */ }
  }
}

function startSetupSequence(bot, say) {
  let done = false;
  let running = false;
  bot.on('message', (jsonMsg) => {
    const t = jsonMsg.toString();
    if (/set parent|inherits|parent of/i.test(t)) done = true;
  });
  const run = async () => {
    if (running || done) return;
    running = true;
    try {
      for (const cmd of SETUP_COMMANDS) {
        say(cmd);
        await sleep(1500);
      }
    } catch (e) { /* bot dropped mid-run */ } finally {
      running = false;
    }
  };
  bot.on('chat', (username, message) => {
    if (username && !ALL_SET.has(username)
        && String(message).trim().toLowerCase() === '!setup') run();
  });
  (async () => {
    await sleep(20000);
    for (let attempt = 1; attempt <= 12 && !done && bot.entity; attempt++) {
      log('Rasel', 'setup commands attempt', attempt);
      await run();
      await sleep(20000); // let LuckPerms replies arrive
      if (!done) await sleep(25000);
    }
    log('Rasel', 'setup sequence ended; LuckPerms success detected:', done);
  })();
}

const COMBAT_LINES = ['Threat spotted! Engaging!', 'Shotru dhora poreche! Ami dekhchhi!', 'Hostile in my sector - moving in!'];
const CLEAR_LINES = ['Sector clear.', 'Elaka nirapod. Patrol cholche.', 'Threat neutralized. Sector clear.'];
function startPoliceDuty(bot, say, name) {
  let coming = false;
  let inCombat = false;
  let lastCombatLine = 0;
  let retreating = false;
  // Come when called by name.
  bot.on('chat', (username, message) => {
    if (!username || ALL_SET.has(username) || coming) return;
    if (!String(message).toLowerCase().includes(name.toLowerCase())) return;
    const player = bot.players[username];
    if (player && player.entity) {
      coming = true;
      walkToward(bot, player.entity.position, { maxMs: 8000, stopDist: 3 })
        .finally(() => { coming = false; });
    }
  });
  // Fight hostile mobs that come close.
  (async () => {
    while (bot.entity) {
      await sleep(1000);
      try {
        // Low health: break off and fall back toward the bunker compound.
        if (bot.health <= 8) {
          if (!retreating) {
            retreating = true;
            say('Health kom! Pichu hottchhi - backup lagbe!');
          }
          await walkToward(bot, { x: COMPOUND.x, z: COMPOUND.z }, { maxMs: 900, stopDist: 3 }).catch(() => {});
          continue;
        }
        if (bot.health > 12) retreating = false;
        let target = null;
        let best = 10;
        for (const e of Object.values(bot.entities)) {
          if (!e || !e.position || e === bot.entity || !HOSTILES.has(e.name)) continue;
          const d = e.position.distanceTo(bot.entity.position);
          if (d < best) { best = d; target = e; }
        }
        if (target) {
          if (!inCombat && Date.now() - lastCombatLine > 45000) {
            lastCombatLine = Date.now();
            if (Math.random() < 0.5) say('Sabdhan! ' + sectorName(bot.entity.position) + ' mob dhukeche!');
            else say(COMBAT_LINES[Math.floor(Math.random() * COMBAT_LINES.length)]);
            try {
              const sword = bot.inventory.items().find((i) => i.name === 'iron_sword');
              if (sword) bot.equip(sword, 'hand').catch(() => {});
            } catch (e) { /* no sword yet */ }
          }
          inCombat = true;
          if (best > 2.4) {
            await walkToward(bot, target.position, { maxMs: 900, stopDist: 2.2 });
          } else {
            await bot.lookAt(target.position.offset(0, (target.height || 1) * 0.7, 0), true).catch(() => {});
            try { bot.attack(target); } catch (e) { /* gone */ }
          }
        } else if (inCombat) {
          inCombat = false;
          if (Date.now() - lastCombatLine > 45000) {
            lastCombatLine = Date.now();
            say(CLEAR_LINES[Math.floor(Math.random() * CLEAR_LINES.length)]);
          }
        }
      } catch (e) { /* next tick */ }
    }
  })();
}

// Build plans in local coords: u = right, v = forward, h = height above
// the ground of that column. Solid placeable blocks only, so placement is
// reliable; every plan is capped (<= 90 blocks) - no big or endless loops.
function buildCellsFor(kind) {
  const cells = [];
  const add = (u, v, h, block) => cells.push({ u, v, h, block });
  if (kind === 'pillar') {
    for (let h = 0; h < 3; h++) add(0, 0, h, 'stone_bricks');
  } else if (kind === 'wall') {
    for (let h = 0; h < 2; h++) for (let u = -1; u <= 1; u++) add(u, 0, h, 'stone_bricks');
  } else if (kind === 'house') {
    for (let h = 0; h < 3; h++) {
      for (let u = -2; u <= 2; u++) for (let v = 0; v <= 4; v++) {
        const edge = (u === -2 || u === 2 || v === 0 || v === 4);
        if (!edge) continue;
        if (v === 0 && u === 0 && h < 2) continue; // door gap
        if (h === 1 && v === 2 && (u === -2 || u === 2)) { add(u, v, h, 'glass'); continue; }
        add(u, v, h, 'oak_planks');
      }
    }
    for (let u = -2; u <= 2; u++) for (let v = 0; v <= 4; v++) add(u, v, 3, 'stone_bricks'); // roof
  } else if (kind === 'farm') {
    for (let u = -3; u <= 3; u++) for (let v = 0; v <= 4; v++) {
      const edge = (u === -3 || u === 3 || v === 0 || v === 4);
      add(u, v, 0, edge ? 'stone_bricks' : 'dirt');
    }
    for (let u = -2; u <= 2; u++) for (let v = 1; v <= 3; v++) {
      add(u, v, 1, ((u + v) % 2 === 0) ? 'pumpkin' : 'melon'); // crop rows (visual)
    }
    add(-3, 0, 1, 'oak_fence'); add(3, 0, 1, 'oak_fence');
    add(-3, 4, 1, 'oak_fence'); add(3, 4, 1, 'oak_fence');
  } else if (kind === 'tower') {
    for (let h = 0; h < 5; h++) {
      for (let u = -1; u <= 1; u++) for (let v = 0; v <= 2; v++) {
        const edge = (u === -1 || u === 1 || v === 0 || v === 2);
        if (!edge) continue;
        if (v === 0 && u === 0 && h < 2) continue; // door gap
        add(u, v, h, 'stone_bricks');
      }
    }
    for (let u = -2; u <= 2; u++) for (let v = -1; v <= 3; v++) add(u, v, 5, 'stone_bricks'); // platform
    for (let u = -2; u <= 2; u++) for (let v = -1; v <= 3; v++) {
      const rim = (u === -2 || u === 2 || v === -1 || v === 3);
      if (rim) add(u, v, 6, 'oak_fence'); // railing
    }
    add(0, 1, 6, 'torch'); // beacon light standing on the platform
  } else if (kind === 'machine') {
    // Compact industrial machine unit: iron frame, processing line
    // (furnace / blast furnace / smoker), hopper feed, redstone lamp with
    // a lever Imran flips on after building, observer + redstone torch.
    add(-1, 0, 0, 'iron_block'); add(0, 0, 0, 'iron_block'); add(1, 0, 0, 'iron_block');
    add(-1, 1, 0, 'furnace'); add(0, 1, 0, 'blast_furnace'); add(1, 1, 0, 'smoker');
    add(-1, 2, 0, 'chest'); add(0, 2, 0, 'crafting_table'); add(1, 2, 0, 'anvil');
    add(-1, 0, 1, 'iron_block'); add(1, 0, 1, 'iron_block'); add(0, 0, 1, 'redstone_torch');
    add(-1, 1, 1, 'hopper'); add(0, 1, 1, 'redstone_lamp'); add(1, 1, 1, 'observer');
    add(0, 2, 1, 'lever'); // on the lamp's front side; activated after the build
  } else if (kind === 'lamp') {
    add(0, 0, 0, 'oak_fence'); add(0, 0, 1, 'oak_fence'); add(0, 0, 2, 'oak_fence');
    add(0, 0, 3, 'redstone_lamp'); add(1, 0, 3, 'lever'); // lever on the lamp's side, Imran flips it on
  } else if (kind === 'factory' || kind === 'workshop') {
    for (let h = 0; h < 3; h++) {
      for (let u = -2; u <= 2; u++) for (let v = 0; v <= 3; v++) {
        const edge = (u === -2 || u === 2 || v === 0 || v === 3);
        if (!edge) continue;
        const corner = (u === -2 || u === 2) && (v === 0 || v === 3);
        if (v === 0 && u === 0 && h < 2) continue; // door gap
        if (corner) { add(u, v, h, 'iron_block'); continue; }
        if (h === 2 && (v === 0 || v === 3) && (u === -1 || u === 1)) { add(u, v, h, 'glass'); continue; }
        add(u, v, h, 'stone_bricks');
      }
    }
    for (let u = -2; u <= 2; u++) for (let v = 0; v <= 3; v++) add(u, v, 3, 'stone_bricks'); // roof
    add(2, 3, 4, 'bricks'); add(2, 3, 5, 'bricks'); // chimney
    add(-1, 1, 0, 'furnace'); add(1, 2, 0, 'crafting_table'); // workshop interior
    add(-1, 1, 1, 'hopper'); // feed hopper over the furnace
    add(1, 1, 0, 'piston'); // press unit
    add(-1, 1, 2, 'redstone_lamp'); add(1, 2, 2, 'redstone_lamp'); // ceiling lamps
  } else if (kind === 'ironfarm') {
    // Iron farm housing unit: a 5x4 villager house (3 beds + 3 workstations
    // inside) with a glass sight window at eye level on the front wall, and
    // a 1x1 glass zombie cage a few open blocks in front of it. Villagers
    // see the zombie through the glass and panic-spawn iron golems; the
    // zombie can never reach them. The open gap (local v 4..6) keeps the
    // sight line clear. Absolute site coords for the /summon populate step
    // are recorded in buildStructureInner (local villager (0,1), zombie (0,8)).
    for (let h = 0; h < 2; h++) {
      for (let u = -2; u <= 2; u++) for (let v = 0; v <= 3; v++) {
        const edge = (u === -2 || u === 2 || v === 0 || v === 3);
        if (!edge) continue;
        if (h === 1 && v === 3 && u >= -1 && u <= 1) { add(u, v, h, 'glass'); continue; } // sight window
        add(u, v, h, 'stone_bricks');
      }
    }
    for (let u = -2; u <= 2; u++) for (let v = 0; v <= 3; v++) add(u, v, 2, 'oak_planks'); // roof
    add(-1, 1, 0, 'white_bed'); add(0, 1, 0, 'white_bed'); add(1, 1, 0, 'white_bed'); // beds
    add(-1, 2, 0, 'composter'); add(0, 2, 0, 'lectern'); add(1, 2, 0, 'blast_furnace'); // workstations
    // Zombie cage: glass ring around local (0, 8), 2 high + glass roof.
    for (let h = 0; h < 2; h++) {
      for (let u = -1; u <= 1; u++) for (let v = 7; v <= 9; v++) {
        if (u === 0 && v === 8) continue; // cage interior
        add(u, v, h, 'glass');
      }
    }
    for (let u = -1; u <= 1; u++) for (let v = 7; v <= 9; v++) add(u, v, 2, 'glass'); // cage roof
    add(-3, 2, 0, 'torch'); add(3, 6, 0, 'torch'); // spawn-proofing lights
  } else if (kind === 'mobgrinder') {
    // Dark-room mob grinder (v1 structure): sealed 5x5 stone box, 3 high,
    // no windows - mobs spawn inside in the dark; door gap on the front.
    for (let h = 0; h <= 2; h++) {
      for (let u = -2; u <= 2; u++) for (let v = 0; v <= 4; v++) {
        const edge = (u === -2 || u === 2 || v === 0 || v === 4);
        if (!edge) continue;
        if (h <= 1 && v === 0 && u === 0) continue; // door gap
        add(u, v, h, 'stone_bricks');
      }
    }
    for (let u = -2; u <= 2; u++) for (let v = 0; v <= 4; v++) add(u, v, 3, 'stone_bricks'); // roof
    add(-1, 2, 0, 'chest'); add(1, 2, 0, 'hopper'); // collection corner (front interior)
  } else if (kind === 'cropfarm') {
    // Water-based crop plot (v1): fenced 7x5 dirt plot, a water channel
    // row through the middle, composter + barrel + a lit lamp post.
    for (let u = -3; u <= 3; u++) for (let v = 0; v <= 4; v++) {
      const edge = (u === -3 || u === 3 || v === 0 || v === 4);
      if (edge && !(v === 0 && u === 0)) add(u, v, 0, 'oak_fence'); // gate gap at front centre
      else if (!edge) add(u, v, 0, 'dirt');
    }
    for (let u = -2; u <= 2; u++) add(u, 2, 0, 'water'); // irrigation channel (may fail to place; counted honestly)
    add(-3, 4, 1, 'composter'); add(3, 4, 1, 'barrel');
    add(0, 0, 1, 'lantern');
  } else if (kind === 'quarters') {
    // Barracks quarters for police/builder: 6x4 stone house, 4 beds,
    // chest, crafting table, lever-lit lamp.
    for (let h = 0; h <= 1; h++) {
      for (let u = -2; u <= 3; u++) for (let v = 0; v <= 3; v++) {
        const edge = (u === -2 || u === 3 || v === 0 || v === 3);
        if (!edge) continue;
        if (h <= 1 && v === 0 && u === 0) continue; // door gap
        add(u, v, h, 'stone_bricks');
      }
    }
    for (let u = -2; u <= 3; u++) for (let v = 0; v <= 3; v++) add(u, v, 2, 'oak_planks'); // roof
    add(-1, 1, 0, 'white_bed'); add(0, 1, 0, 'white_bed'); add(1, 1, 0, 'white_bed'); add(2, 1, 0, 'white_bed');
    add(-1, 2, 0, 'chest'); add(2, 2, 0, 'crafting_table');
    add(0, 2, 1, 'redstone_lamp'); add(1, 2, 1, 'lever');
  } else if (kind === 'goldfarm') {
    // Double nether-portal zombified-piglin farm (v1): stone platform,
    // two obsidian frames, hopper/chest collection at the base.
    for (let u = -3; u <= 3; u++) for (let v = 0; v <= 4; v++) add(u, v, 0, 'stone_bricks'); // platform 7x5
    for (const c of [-2, 2]) {
      add(c - 1, 2, 1, 'obsidian'); add(c, 2, 1, 'obsidian'); add(c + 1, 2, 1, 'obsidian'); // frame base
      add(c - 1, 2, 2, 'obsidian'); add(c + 1, 2, 2, 'obsidian');
      add(c - 1, 2, 3, 'obsidian'); add(c + 1, 2, 3, 'obsidian');
      add(c - 1, 2, 4, 'obsidian'); add(c, 2, 4, 'obsidian'); add(c + 1, 2, 4, 'obsidian'); // frame top
      add(c, 2, 2, 'nether_portal'); add(c, 2, 3, 'nether_portal'); // lit later by Rasel /setblock
    }
    add(-3, 4, 1, 'chest'); add(3, 4, 1, 'chest');
    add(-2, 4, 1, 'hopper'); add(2, 4, 1, 'hopper');
    add(-3, 0, 1, 'torch'); add(3, 0, 1, 'torch');
  } else if (kind === 'bunker') {
    // Fortified war bunker (surface stronghold): deepslate-tile floor,
    // deepslate-brick walls with obsidian corners, solid roof, an iron
    // door flanked by sticky pistons, and an armory inside (crafting
    // table, anvil, chest, armor stand, lever-lit redstone lamp).
    for (let u = -2; u <= 1; u++) for (let v = 0; v <= 3; v++) add(u, v, 0, 'deepslate_tiles'); // floor 4x4
    for (let h = 1; h <= 2; h++) {
      for (let u = -2; u <= 1; u++) for (let v = 0; v <= 3; v++) {
        const edge = (u === -2 || u === 1 || v === 0 || v === 3);
        if (!edge) continue;
        if (v === 0 && u === 0) continue; // doorway gap
        const corner = (u === -2 || u === 1) && (v === 0 || v === 3);
        add(u, v, h, corner ? 'obsidian' : 'deepslate_bricks');
      }
    }
    for (let u = -2; u <= 1; u++) for (let v = 0; v <= 3; v++) add(u, v, 3, 'deepslate_bricks'); // roof
    add(0, 0, 1, 'iron_door'); // doorway (bottom half)
    add(-1, -1, 1, 'sticky_piston'); add(1, -1, 1, 'sticky_piston'); // piston door machinery, outside front wall
    add(0, 1, 2, 'redstone_lamp'); add(1, 1, 2, 'lever'); // ceiling lamp + switch (activated after build)
    add(-1, 1, 1, 'crafting_table'); add(0, 1, 1, 'anvil'); // armory
    add(-1, 2, 1, 'chest'); add(0, 2, 1, 'armor_stand');
  }
  return cells.slice(0, 90);
}

async function buildStructure(bot, kind, say) {
  if (!Vec3) return false;
  if (LAG_PAUSE) { log('Imran', 'build', kind, 'postponed: lag guard active'); return false; }
  if (!bot.game || bot.game.gameMode !== 'creative') {
    log('Imran', 'build skipped: not in creative mode');
    return false;
  }
  bot.__busyBuild = true;
  try {
    if (kind === 'bunker') return await buildBunkerViaCommands(bot, say);
    if (kind === 'goldfarm') return await buildGoldfarmViaCommands(bot, say);
    const result = await buildStructureInner(bot, kind, say);
    if (result && result.cells && result.cells.length) {
      let present = 0;
      for (const c of result.cells) {
        try {
          const b = bot.blockAt(new Vec3(c.x, c.y, c.z));
          if (b && b.name === c.block) present++;
        } catch (e) { /* count as missing */ }
      }
      log('Imran', 'build', kind, 'verified:', present, 'of', result.cells.length, 'blocks present in world');
      try {
        const xs = result.cells.map((c) => c.x), zs = result.cells.map((c) => c.z), ys = result.cells.map((c) => c.y);
        log('Imran', 'build', kind, 'site: x', Math.min(...xs), '..', Math.max(...xs),
          '| y', Math.min(...ys), '..', Math.max(...ys), '| z', Math.min(...zs), '..', Math.max(...zs));
      } catch (e) { /* bounds are informational */ }
      if (present < result.cells.length * 0.6) {
        log('Imran', 'build', kind, 'LOW completion - likely reach/mode problem, not silently ok');
      }
      // Iron farm verified: publish the site, announce, and let Rasel
      // populate it with villagers + the caged zombie.
      if (kind === 'goldfarm' && result.site && result.site.portalCells && result.site.portalCells.length
          && present >= result.cells.length * 0.6) {
        lightGoldfarmPortals(result.site.portalCells);
      }
      if (kind === 'ironfarm' && result.site && result.site.villager && result.site.zombie
          && present >= result.cells.length * 0.6) {
        IRONFARM_SITE.villager = result.site.villager;
        IRONFARM_SITE.zombie = result.site.zombie;
        if (say) say('Iron farm ready - Rasel, villagers pathao!');
        populateIronFarm();
      }
      return present > 0;
    }
    return !!result;
  } finally { bot.__busyBuild = false; }
}

// After a verified ironfarm build, Rasel (OP) populates it from chat:
// 3 villagers inside the house (slight offsets so they do not stack) and
// 1 persistent named zombie inside the glass cage, ~2 s apart. Runs only
// once per boot per completed build; if the site is unknown or Rasel is
// offline it does nothing.
async function populateIronFarm() {
  if (ironfarmPopulated) return;
  const v = IRONFARM_SITE.villager;
  const z = IRONFARM_SITE.zombie;
  if (!v || !z) return;
  const raselSay = BOT_CHAT.Rasel;
  if (!raselSay) {
    log('Imran', 'ironfarm populate skipped: Rasel not online');
    return;
  }
  ironfarmPopulated = true;
  const spots = [
    [v.x, v.y, v.z],
    [v.x + 0.7, v.y, v.z + 0.3],
    [v.x - 0.7, v.y, v.z + 0.3],
  ];
  try {
    for (const [sx, sy, sz] of spots) {
      raselSay(`/summon villager ${sx} ${sy} ${sz}`);
      await sleep(2000);
    }
    raselSay(`/summon zombie ${z.x} ${z.y} ${z.z} {PersistenceRequired:1b,CustomName:'{"text":"FarmZombie"}',CustomNameVisible:0b}`);
    log('Imran', 'ironfarm populate: summoned 3 villagers + 1 zombie at villager', posKey(v.x, v.y, v.z), 'zombie', posKey(z.x, z.y, z.z));
  } catch (e) {
    log('Imran', 'ironfarm populate error:', e.message);
  }
}

const BUILD_SITE = { x: 84, z: -40 }; // industrial/war compound, ~150 blocks from the city anchor

async function buildStructureInner(bot, kind, say) {
  // Zone control: never build in the city centre / near spawn. Preferred
  // route: Rasel teleports Imran straight to the build compound (no
  // pathfinding, no stuck walks). Fallback: walk out as before.
  try {
    const posT = bot.entity.position;
    const dSite = Math.hypot(posT.x - BUILD_SITE.x, posT.z - BUILD_SITE.z);
    const wrongHeight = posT.y < 60 || posT.y > 74;
    if (dSite > 25 || wrongHeight) {
      const raselSay = BOT_CHAT.Rasel;
      if (raselSay) {
        raselSay('/tp Imran ' + BUILD_SITE.x + ' 80 ' + BUILD_SITE.z);
        log('Imran', 'build site: Rasel teleported Imran to', BUILD_SITE.x + ',80,' + BUILD_SITE.z);
        await sleep(3500);
      }
    }
  } catch (e) { log('Imran', 'build site tp error:', e.message); }
  try {
    const pos0 = bot.entity.position;
    const d0 = Math.hypot(pos0.x - CITY_ANCHOR.x, pos0.z - CITY_ANCHOR.z);
    if (d0 < 25) {
      const away = d0 > 1
        ? { x: CITY_ANCHOR.x + (pos0.x - CITY_ANCHOR.x) / d0 * 32, z: CITY_ANCHOR.z + (pos0.z - CITY_ANCHOR.z) / d0 * 32 }
        : { x: CITY_ANCHOR.x + 32, z: CITY_ANCHOR.z };
      log('Imran', 'build zone: too close to spawn (' + Math.round(d0) + '), walking out first');
      await walkToward(bot, away, { maxMs: 9000, stopDist: 1.5 });
      const pos1 = bot.entity.position;
      const d1 = Math.hypot(pos1.x - CITY_ANCHOR.x, pos1.z - CITY_ANCHOR.z);
      if (d1 < 25) {
        log('Imran', 'build refused: still too close to spawn (' + Math.round(d1) + ')');
        return false;
      }
    }
  } catch (e) { /* zone check is best-effort; build continues */ }
  const plan = buildCellsFor(kind);
  if (!plan.length) return false;
  const yaw = bot.entity.yaw;
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const px = -fz;
  const pz = fx;
  const origin = bot.entity.position;
  const frontDist = kind === 'wall' || kind === 'pillar' ? 2 : 4;
  const centerX = Math.floor(origin.x + fx * frontDist);
  const centerZ = Math.floor(origin.z + fz * frontDist);
  // Resolve each cell to world coords with its own column ground height.
  const resolved = [];
  for (const c of plan) {
    const wx = centerX + Math.round(px * c.u + fx * c.v);
    const wz = centerZ + Math.round(pz * c.u + fz * c.v);
    let groundY = null;
    for (let y = Math.floor(origin.y) + 2; y >= Math.floor(origin.y) - 6; y--) {
      const b = bot.blockAt(new Vec3(wx, y, wz));
      if (b && b.boundingBox === 'block') { groundY = y; break; }
    }
    if (groundY === null) continue;
    resolved.push({ x: wx, y: groundY + 1 + c.h, z: wz, block: c.block, h: c.h, v: c.v });
  }
  // Iron farm: resolve the two summon spots to absolute floor coords using
  // the same local->world transform and ground scan as the cells above.
  let site = null;
  if (kind === 'ironfarm') {
    const toWorldFloor = (u, v) => {
      const wx = centerX + Math.round(px * u + fx * v);
      const wz = centerZ + Math.round(pz * u + fz * v);
      for (let y = Math.floor(origin.y) + 2; y >= Math.floor(origin.y) - 6; y--) {
        const b = bot.blockAt(new Vec3(wx, y, wz));
        if (b && b.boundingBox === 'block') return { x: wx, y: y + 1, z: wz };
      }
      return null;
    };
    site = { villager: toWorldFloor(0, 1), zombie: toWorldFloor(0, 8) };
  }
  if (kind === 'goldfarm') {
    site = { portalCells: resolved.filter((c) => c.block === 'nether_portal').map((c) => ({ x: c.x, y: c.y, z: c.z })) };
  }
  // Place row by row (local v = depth row): walk close to each row first,
  // because the server rejects placements beyond reach (~5 blocks).
  const rows = new Map();
  for (const cell of resolved) {
    if (!rows.has(cell.v)) rows.set(cell.v, []);
    rows.get(cell.v).push(cell);
  }
  let placed = 0;
  for (const v of Array.from(rows.keys()).sort((a, b) => a - b)) {
    const rowCells = rows.get(v).sort((a, b) => a.h - b.h);
    try {
      const cx = rowCells.reduce((a, c) => a + c.x, 0) / rowCells.length;
      const cz = rowCells.reduce((a, c) => a + c.z, 0) / rowCells.length;
      await walkToward(bot, { x: cx - fx * 2, z: cz - fz * 2 }, { maxMs: 2600, stopDist: 0.8 });
    } catch (e) { /* walk is best-effort */ }
    for (const cell of rowCells) {
      try {
        const ok = await placeBlockAt(bot, cell.x, cell.y, cell.z, cell.block);
        if (ok) {
          placed++;
          rememberBuilt(cell.x, cell.y, cell.z, cell.block);
          if (say && placed % 25 === 0) say('Build cholche... ' + placed + ' block bosano hoyeche.');
        }
      } catch (e) { /* skip this cell, keep building */ }
      await sleep(200);
    }
  }
  // Switch on any lever this build placed (lights the redstone lamps).
  for (const cell of resolved.filter((c) => c.block === 'lever')) {
    try {
      await walkToward(bot, { x: cell.x, z: cell.z }, { maxMs: 2200, stopDist: 2.2 });
      const lb = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
      if (lb && lb.name === 'lever') {
        await bot.activateBlock(lb);
        log('Imran', 'activated lever at', posKey(cell.x, cell.y, cell.z), '- lamp on');
      }
    } catch (e) { log('Imran', 'lever activation failed:', e.message); }
  }
  log('Imran', 'build', kind, 'placed', placed, 'of', resolved.length, 'blocks');
  return { placed, cells: resolved, site };
}

const TEST_MATERIALS = new Set(['stone_bricks', 'oak_planks', 'pumpkin', 'melon',
  'oak_fence', 'iron_block', 'glass', 'bricks', 'furnace', 'crafting_table', 'dirt']);
function startPatrolScan(bot, say, name) {
  let lastChatDispatch = 0;
  (async () => {
    await sleep(30000);
    while (bot.entity) {
      await sleep(15000);
      if (!bot.entity || !Vec3) break;
      try {
        const pos = bot.entity.position;
        let dispatched = 0;
        // (a) Missing blocks in bot-built structures nearby -> repair order.
        for (const [key, blockName] of BUILT_BLOCKS) {
          if (dispatched >= 3) break;
          const [bx, by, bz] = key.split(',').map(Number);
          if (Math.abs(bx - pos.x) > 18 || Math.abs(bz - pos.z) > 18) continue;
          if (REPAIR_QUEUE.has(key)) continue;
          const cur = bot.blockAt(new Vec3(bx, by, bz));
          if (cur && cur.name === 'air') {
            queueRepair(bx, by, bz, blockName, 'patrol scan by ' + name);
            log(name, 'PROBLEM FOUND: missing', blockName, 'at', key);
            log(name, 'DISPATCH -> Imran: repair', blockName, 'at', key);
            dispatched++;
          }
        }
        // (b) Stray floating test-material blocks near roads/spawn -> remove order.
        if (dispatched === 0) {
          const cx = Math.floor(pos.x);
          const cz = Math.floor(pos.z);
          let strayFound = 0;
          for (let x = cx - 12; x <= cx + 12 && strayFound === 0; x++) {
            for (let z = cz - 12; z <= cz + 12 && strayFound === 0; z++) {
              const below = bot.blockAt(new Vec3(x, CITY_ANCHOR.y, z));
              if (below && TEST_MATERIALS.has(below.name)) continue;
              for (let y = CITY_ANCHOR.y; y <= CITY_ANCHOR.y + 5; y++) {
                const b = bot.blockAt(new Vec3(x, y, z));
                if (b && TEST_MATERIALS.has(b.name)) {
                  const key = posKey(x, y, z);
                  if (REMOVE_BLACKLIST.has(key)) continue;
                  if (!REMOVE_QUEUE.has(key)) {
                    REMOVE_QUEUE.set(key, { x, y, z, name: b.name, by: name });
                    log(name, 'PROBLEM FOUND: stray', b.name, 'at', key);
                    log(name, 'DISPATCH -> Imran: remove stray', b.name, 'at', key);
                    strayFound++;
                    dispatched++;
                  }
                  break;
                }
              }
            }
          }
        }
        // Visible dispatch in chat, at most once per 30 s (no spam).
        if (dispatched > 0 && Date.now() - lastChatDispatch > 30000) {
          lastChatDispatch = Date.now();
          say('Imran, move out to fix! Problem spotted in my sector - dispatch coordinates logged.');
        }
      } catch (e) { /* scan is best-effort */ }
    }
  })();
}

function startCleanupSweep(bot, say, name) {
  if (LAG_PAUSE) { log(name, 'cleanup postponed: lag guard active'); return; }
  (async () => {
    await sleep(45000); // let chunks around spawn load
    if (!bot.entity || !Vec3) return;
    log(name, 'gamemode check at cleanup time:', bot.game ? bot.game.gameMode : 'unknown');
    if (!bot.game || bot.game.gameMode !== 'creative') {
      log(name, 'CLEANUP skipped: Imran not in creative mode');
      return;
    }
    try {
      const candidates = [];
      const seen = new Set();
      const collectColumn = (x, z, bottomY) => {
        const below = bot.blockAt(new Vec3(x, bottomY - 1, z));
        if (below && TEST_MATERIALS.has(below.name)) return; // continues below = real building
        const stack = [];
        for (let y = bottomY; y <= bottomY + 16; y++) {
          const b = bot.blockAt(new Vec3(x, y, z));
          if (b && TEST_MATERIALS.has(b.name)) stack.push({ x, y, z, name: b.name });
        }
        if (!stack.length || stack.length > 12) return;
        for (const c of stack) {
          const key = posKey(c.x, c.y, c.z);
          if (!seen.has(key)) { seen.add(key); candidates.push(c); }
        }
      };
      // Targeted box: the exact area where the self-test farm/factory stand
      // (around -61,66,-46, next to the road/crossing at spawn).
      for (let x = -75; x <= -47; x++) for (let z = -60; z <= -32; z++) collectColumn(x, z, CITY_ANCHOR.y);
      // General scan: floating stray blocks around the anchor.
      for (let x = CITY_ANCHOR.x - 20; x <= CITY_ANCHOR.x + 20; x++) {
        for (let z = CITY_ANCHOR.z - 20; z <= CITY_ANCHOR.z + 20; z++) collectColumn(x, z, CITY_ANCHOR.y + 1);
      }
      if (!candidates.length) {
        log(name, 'CLEANUP: no stray test blocks found near spawn');
        return;
      }
      log(name, 'CLEANUP: removing', candidates.length, 'stray test blocks near spawn');
      candidates.sort((a, b) => b.y - a.y);
      const counts = {};
      let removed = 0;
      for (const c of candidates.slice(0, 500)) {
        if (!bot.entity) break;
        try {
          REPAIR_SUPPRESS.set(posKey(c.x, c.y, c.z), Date.now());
          BUILT_BLOCKS.delete(posKey(c.x, c.y, c.z));
          const d = bot.entity.position.distanceTo(new Vec3(c.x, c.y, c.z));
          if (d > 4) await walkToward(bot, { x: c.x, z: c.z }, { maxMs: 2600, stopDist: 2.2 });
          const blk = bot.blockAt(new Vec3(c.x, c.y, c.z));
          if (!blk || blk.name !== c.name) continue;
          await Promise.race([
            bot.dig(blk),
            sleep(7000).then(() => { throw new Error('dig timeout'); }),
          ]);
          const after = bot.blockAt(new Vec3(c.x, c.y, c.z));
          if (after && after.name === 'air') {
            removed++;
            counts[c.name] = (counts[c.name] || 0) + 1;
          }
        } catch (e) { /* skip this block */ }
      }
      log(name, 'CLEANUP DONE removed', removed, 'blocks:', JSON.stringify(counts));
      if (removed > 0) say('Cleanup: shohr er majhkhan theke ' + removed + ' ta ultapalta block shoriye dilam.');
    } catch (e) {
      log(name, 'CLEANUP error:', e.message);
    }
  })();
}

function startBuilderDuty(bot, say, name) {
  let lastBuild = 0;
  let building = false;
  bot.on('chat', async (username, message) => {
    if (!username || ALL_SET.has(username)) return;
    const m = String(message).trim().toLowerCase();
    if (!m.includes('!build')) return;
    let kind = null;
    if (m.includes('goldfarm')) kind = 'goldfarm';
    else if (m.includes('grinder') || m.includes('mob')) kind = 'mobgrinder';
    else if (m.includes('crop')) kind = 'cropfarm';
    else if (m.includes('quarter') || m.includes('barrack')) kind = 'quarters';
    else if (m.includes('bunker')) kind = 'bunker';
    else if (m.includes('ironfarm')) kind = 'ironfarm'; // before 'farm': "ironfarm" contains "farm"
    else if (m.includes('machine')) kind = 'machine';
    else if (m.includes('lamp') || m.includes('light')) kind = 'lamp';
    else if (m.includes('factory') || m.includes('workshop')) kind = 'factory';
    else if (m.includes('farm')) kind = 'farm';
    else if (m.includes('house')) kind = 'house';
    else if (m.includes('tower')) kind = 'tower';
    else if (m.includes('pillar')) kind = 'pillar';
    else if (m.includes('wall')) kind = 'wall';
    if (!kind) { say('Build korte lekho: !build farm / !build factory / !build machine / !build house / !build tower / !build lamp / !build wall / !build pillar / !build ironfarm / !build bunker / !build goldfarm / !build mobgrinder / !build cropfarm / !build quarters'); return; }
    const now = Date.now();
    if (building || now - lastBuild < 20000) { say('Ekta build cholche, ektu wait koro.'); return; }
    building = true;
    lastBuild = now;
    try {
      say(kind + ' banano shuru korchi...');
      const ok = await buildStructure(bot, kind, say);
      say(ok ? (kind + ' ready! Dekhe jao.') : 'Build holo na - hoy creative mode nei, noy build zone er baire jete parini.');
    } catch (e) {
      log(name, 'build error:', e.message);
    } finally {
      building = false;
    }
  });
}

// One-time, env-gated auto build: with IRONFARM_ONCE=1, Imran builds the
// iron farm himself once per process run, ~70 s after spawn (same settle
// pattern as the cleanup sweep), through the exact same buildStructure
// entry point as the !build ironfarm chat command - so the post-build
// verify and the Rasel populate step happen identically. Without the env
// var this returns immediately and nothing changes.
function startIronFarmAutoTrigger(bot, say, name) {
  if (process.env.IRONFARM_ONCE !== '1') return;
  (async () => {
    await sleep(70000); // let spawn settle and chunks load
    if (ironfarmAutoTriggered) return;
    if (!bot.entity) return;
    if (bot.__busyBuild) return; // a build is already in progress - skip silently
    ironfarmAutoTriggered = true;
    log(name, 'ironfarm auto-trigger (IRONFARM_ONCE) - building now');
    try {
      await buildStructure(bot, 'ironfarm', say);
    } catch (e) {
      log(name, 'ironfarm auto-trigger error:', e.message);
    }
  })();
}

// One-time, env-gated build queue: with BOT_BUILD_ONCE="bunker,tower"
// Imran builds each listed kind once per process run, in order, starting
// ~100 s after spawn and waiting whenever another build is in progress.
// The env vars must be removed after the builds verify, or the next
// restart would build duplicates.
const BUILD_ONCE_KINDS = (process.env.BOT_BUILD_ONCE || '')
  .split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
let buildOnceDone = false;
function startBuildOnceTrigger(bot, say, name) {
  if (!BUILD_ONCE_KINDS.length) return;
  (async () => {
    await sleep(100000);
    if (buildOnceDone) return;
    buildOnceDone = true;
    for (const kind of BUILD_ONCE_KINDS) {
      try {
        // Wait out any build already running (iron farm goes first).
        for (let w = 0; w < 30 && bot.__busyBuild; w++) await sleep(20000);
        if (!bot.entity) return;
        log(name, 'build-once trigger - building', kind, 'now');
        await buildStructure(bot, kind, say);
      } catch (e) {
        log(name, 'build-once error for', kind, ':', e.message);
      }
      await sleep(5000);
    }
    log(name, 'build-once queue finished:', BUILD_ONCE_KINDS.join(','));
  })();
}

async function lightGoldfarmPortals(portalCells) {
  const raselSay = BOT_CHAT.Rasel;
  if (!raselSay) { log('Imran', 'goldfarm portal lighting skipped: Rasel not online'); return; }
  try {
    for (const c of portalCells) {
      raselSay('/setblock ' + c.x + ' ' + c.y + ' ' + c.z + ' nether_portal');
      await sleep(800);
    }
    log('Imran', 'goldfarm portals lit at', portalCells.length, 'cells');
  } catch (e) { log('Imran', 'goldfarm portal lighting error:', e.message); }
}

// Underground bunker, built by Rasel's OP commands (fills/setblocks) at
// fixed coordinates under the build compound, then verified block by
// block from inside by Imran. Room: x 78..90, y 44..54, z -46..-34;
// entrance shaft at (84, -47) with ladders, iron door + piston frame.
async function buildBunkerViaCommands(bot, say) {
  const raselSay = BOT_CHAT.Rasel;
  if (!raselSay) { log('Imran', 'bunker skipped: Rasel not online'); return false; }
  const cmds = [
    '/fill 78 44 -46 90 44 -34 deepslate_tiles',
    '/fill 78 45 -46 90 54 -34 deepslate_bricks',
    '/fill 79 45 -45 89 52 -35 air',
    '/fill 78 45 -46 78 54 -46 obsidian',
    '/fill 90 45 -46 90 54 -46 obsidian',
    '/fill 78 45 -34 78 54 -34 obsidian',
    '/fill 90 45 -34 90 54 -34 obsidian',
    '/fill 84 45 -46 84 46 -46 air',
    '/fill 84 45 -47 84 68 -47 air',
    '/fill 84 45 -47 84 66 -47 ladder[facing=south]',
    '/setblock 84 45 -46 iron_door[facing=south,half=lower]',
    '/setblock 84 46 -46 iron_door[facing=south,half=upper]',
    '/setblock 83 45 -46 sticky_piston[facing=east]',
    '/setblock 85 45 -46 sticky_piston[facing=west]',
    '/setblock 84 52 -40 redstone_lamp',
    '/setblock 85 52 -40 lever[facing=east]',
    '/setblock 80 45 -44 chest',
    '/setblock 88 45 -44 chest',
    '/setblock 80 45 -36 crafting_table',
    '/setblock 88 45 -36 anvil',
    '/setblock 84 45 -35 enchanting_table',
    '/summon armor_stand 82 45 -36',
    '/summon armor_stand 86 45 -36',
  ];
  try {
    for (const cmd of cmds) { raselSay(cmd); await sleep(1200); }
    log('Imran', 'bunker commands sent:', cmds.length);
    if (say) say('Bunker toiri hochche - underground war room!');
    // Send Imran inside and verify the room block by block.
    raselSay('/tp Imran 84 46 -40');
    await sleep(3500);
    const checks = [
      [84, 44, -40, 'deepslate_tiles'],
      [78, 50, -40, 'deepslate_bricks'],
      [78, 50, -46, 'obsidian'],
      [84, 48, -40, 'air'],
      [84, 45, -46, 'iron_door'],
      [84, 52, -40, 'redstone_lamp'],
      [80, 45, -44, 'chest'],
    ];
    let ok = 0;
    for (const [x, y, z, want] of checks) {
      try {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (b && b.name === want) ok++;
        else log('Imran', 'bunker check miss at', posKey(x, y, z), '- want', want, 'got', b ? b.name : 'null');
      } catch (e) { /* counted as miss */ }
    }
    log('Imran', 'build bunker verified:', ok, 'of', checks.length, 'sample checks');
    log('Imran', 'build bunker site: x 78 .. 90 | y 44 .. 54 | z -46 .. -34 | entrance shaft at 84, -47 (ladders), door at 84, 45, -46');
    // Light the lamp: flip the lever beside it.
    try {
      const lb = bot.blockAt(new Vec3(85, 52, -40));
      if (lb && lb.name === 'lever') { await bot.activateBlock(lb); log('Imran', 'bunker lever activated - lamp on'); }
    } catch (e) { log('Imran', 'bunker lever activation failed:', e.message); }
    return ok >= 4;
  } catch (e) {
    log('Imran', 'bunker build error:', e.message);
    return false;
  }
}

// Gold farm via OP commands at fixed coordinates east of the bunker:
// solid stone platform (top y=64), two obsidian portal frames (interior
// 2x3) facing north at z=-42 and z=-38, portals lit by /fill, hopper +
// chest collection set into the platform face.
async function buildGoldfarmViaCommands(bot, say) {
  const raselSay = BOT_CHAT.Rasel;
  if (!raselSay) { log('Imran', 'goldfarm skipped: Rasel not online'); return false; }
  const cmds = [
    '/fill 96 60 -44 102 64 -36 stone_bricks',
    // frame 1 (centre x=98, z=-42)
    '/fill 97 65 -42 100 65 -42 obsidian',
    '/fill 97 66 -42 97 68 -42 obsidian',
    '/fill 100 66 -42 100 68 -42 obsidian',
    '/fill 97 69 -42 100 69 -42 obsidian',
    '/fill 98 66 -42 99 68 -42 nether_portal',
    // frame 2 (centre x=98, z=-38)
    '/fill 97 65 -38 100 65 -38 obsidian',
    '/fill 97 66 -38 97 68 -38 obsidian',
    '/fill 100 66 -38 100 68 -38 obsidian',
    '/fill 97 69 -38 100 69 -38 obsidian',
    '/fill 98 66 -38 99 68 -38 nether_portal',
    // collection at the platform base
    '/setblock 98 64 -35 hopper',
    '/setblock 99 64 -35 chest',
    '/setblock 98 65 -35 torch',
  ];
  try {
    for (const cmd of cmds) { raselSay(cmd); await sleep(1200); }
    log('Imran', 'goldfarm commands sent:', cmds.length);
    if (say) say('Gold farm toiri hochche - double portal!');
    raselSay('/tp Imran 98 66 -40');
    await sleep(3500);
    const checks = [
      [98, 64, -40, 'stone_bricks'],
      [97, 65, -42, 'obsidian'],
      [98, 67, -42, 'nether_portal'],
      [98, 67, -38, 'nether_portal'],
      [100, 69, -38, 'obsidian'],
      [99, 64, -35, 'chest'],
    ];
    let ok = 0;
    for (const [x, y, z, want] of checks) {
      try {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (b && b.name === want) ok++;
        else log('Imran', 'goldfarm check miss at', posKey(x, y, z), '- want', want, 'got', b ? b.name : 'null');
      } catch (e) { /* counted as miss */ }
    }
    log('Imran', 'build goldfarm verified:', ok, 'of', checks.length, 'sample checks');
    log('Imran', 'build goldfarm site: x 96 .. 102 | y 60 .. 69 | z -44 .. -35 | portals at z -42 and z -38');
    return ok >= 4;
  } catch (e) {
    log('Imran', 'goldfarm build error:', e.message);
    return false;
  }
}

let lastBanterAt = 0;
let pendingBanter = null;
const COMPOUND = { x: 84, z: -40 }; // build compound / bunker area
const FARM_SITE = { x: 84, z: -45 };
const RAIN_LINES = ['Brishti shuru holo, ami chhad er niche jachchi!', 'Akasher obostha kharap, barack e phiri.', 'Brishti te bhijle thanda lagbe, ashroy nichchi.'];
const BANTER_LINES = ['aj kaj kamon chollo?', 'farm er obostha dekhecho?', 'raate tohol e ber hobo, prostut thako.', 'bazaar e notun kichu elo naki?', 'bunker ta ekdom ready, dekhe jao.'];
const BANTER_REPLIES = ['hmm, shob thikthak cholche.', 'ha, dekhlam - darun hoyeche!', 'ami prostut achi, chinta nai.', 'cholche motamuti, aro bhalo hobe.', 'obosshoi, ekshathe dekhbo.'];

function sectorName(pos) {
  if (!pos) return 'Kachakachi elakay';
  if (Math.hypot(pos.x - CITY_ANCHOR.x, pos.z - CITY_ANCHOR.z) < 20) return 'Shohorer majhkhane';
  if (Math.hypot(pos.x - COMPOUND.x, pos.z - COMPOUND.z) < 25) return 'Bunker elakay';
  return 'Kachakachi elakay';
}

function routinePhase(bot) {
  try {
    const t = bot.time.timeOfDay;
    if (t < 6000) return 'morning';
    if (t < 12000) return 'midday';
    return 'night';
  } catch (e) { return 'morning'; }
}

function phaseCenterFor(role, phase) {
  if (phase === 'night') {
    if (role === 'police') return { x: CITY_ANCHOR.x, z: CITY_ANCHOR.z }; // night patrol stays in the city
    return { x: COMPOUND.x, z: COMPOUND.z }; // everyone else returns to quarters / bunker
  }
  if (phase === 'morning' && role === 'builder') return { x: FARM_SITE.x, z: FARM_SITE.z };
  return { x: CITY_ANCHOR.x, z: CITY_ANCHOR.z }; // market / plaza / spawn area
}

// Player orders: follow / stop / come to the bunker / Nabil's city tour.
// Registered once per bot inside startBot (see the call below).
function startOrderHandler(bot, say, name) {
  bot.__follow = null;
  bot.on('chat', async (username, message) => {
    try {
      if (!username || username === name || ALL_SET.has(username)) return;
      const lower = String(message || '').toLowerCase();
      const named = lower.includes(name.toLowerCase());
      if (/(^|\s)(stop|thamo|tham|darao)(\s|$)/.test(lower) && (named || bot.__follow === username)) {
        bot.__follow = null;
        try { bot.clearControlStates(); } catch (e) {}
        say('Thik ache, ekhanei thaklam.');
        return;
      }
      if (!named) return;
      if (lower.includes('follow') || lower.includes('pichu')) {
        bot.__follow = username;
        say(username + ', ami pichu pichu ashchhi!');
        return;
      }
      if (lower.includes('bunker')) {
        const pos = bot.entity.position;
        if (Math.hypot(pos.x - COMPOUND.x, pos.z - COMPOUND.z) > 30 && BOT_CHAT.Rasel) {
          BOT_CHAT.Rasel('/tp ' + name + ' ' + COMPOUND.x + ' 72 ' + COMPOUND.z);
          say('Bunker er dike jachchi!');
        } else {
          say('Bunker e jachchi!');
          walkToward(bot, { x: COMPOUND.x, z: COMPOUND.z }, { maxMs: 9000, stopDist: 2.5 }).catch(() => {});
        }
        return;
      }
      if (name === 'Nabil' && (lower.includes('tour') || lower.includes('dekhaw') || lower.includes('show') || lower.includes('ghure'))) {
        if (bot.__touring) return;
        bot.__touring = true;
        say('Cholo, shoher ar bunker ghure dekhai! Amar pichu pichu asho.');
        const stops = [
          [{ x: CITY_ANCHOR.x, z: CITY_ANCHOR.z }, 'Eta amader shoher kendro - spawn elaka.'],
          [{ x: 84, z: -45 }, 'Eta Imran er iron farm - ekhane villager ra kaj kore.'],
          [{ x: 98, z: -40 }, 'Eta double-portal gold farm.'],
          [{ x: 84, z: -47 }, 'Ar eta bunker er secret entrance - niche war room!'],
          [{ x: 86, z: -40 }, 'Pashe watchtower - ekhan theke pura elaka dekha jay.'],
        ];
        try {
          for (const [pt, line] of stops) {
            await walkToward(bot, pt, { maxMs: 14000, stopDist: 2.5 }).catch(() => {});
            say(line);
            await sleep(2500);
          }
          say('Tour shesh! Kichu janar thakle amake bolo.');
        } catch (e) { /* tour is best-effort */ }
        bot.__touring = false;
      }
    } catch (e) { log(name, 'order handler error:', e.message); }
  });
  // Follow engine: trail the ordering player, but never roam more than
  // 64 blocks from the city anchor or the compound (chunk-load safety).
  (async () => {
    while (bot.entity) {
      await sleep(1500);
      try {
        if (!bot.__follow || bot.__busyBuild) continue;
        const pl = bot.players[bot.__follow];
        if (!pl || !pl.entity) { bot.__follow = null; continue; }
        const pp = pl.entity.position;
        const nearCity = Math.hypot(pp.x - CITY_ANCHOR.x, pp.z - CITY_ANCHOR.z) < 64
          || Math.hypot(pp.x - COMPOUND.x, pp.z - COMPOUND.z) < 64;
        if (!nearCity) { bot.__follow = null; say('Etodur jete parbo na - shoher kachakachii thakte hobe.'); continue; }
        if (pp.distanceTo(bot.entity.position) > 3.5) {
          await walkToward(bot, pp, { maxMs: 1200, stopDist: 2.5 }).catch(() => {});
        }
      } catch (e) { /* next tick */ }
    }
  })();
}

// One-time farm audit (env IRONFARM_AUDIT=1): re-checks every planned
// iron farm cell in the world (the build landed at origin (84,-44),
// forward -z), lists what is missing, repairs gaps with Rasel's
// /setblock, then scans nearby entities (villagers / zombie / golems)
// and the gold farm's portal cells + piglins.
async function auditFarms(bot, say) {
  const raselSay = BOT_CHAT.Rasel;
  if (raselSay) {
    raselSay('/tp Imran 84 64 -47');
    await sleep(4000);
  }
  const plan = buildCellsFor('ironfarm');
  const missing = [];
  let checked = 0;
  for (const c of plan) {
    const wx = 84 + c.u;
    const wz = -44 - c.v;
    let groundY = null;
    for (let y = 64; y >= 54; y--) {
      const b = bot.blockAt(new Vec3(wx, y, wz));
      if (b && b.boundingBox === 'block') { groundY = y; break; }
    }
    if (groundY === null) { missing.push({ x: wx, y: null, z: wz, block: c.block, got: 'no ground' }); continue; }
    const wy = groundY + 1 + c.h;
    const b = bot.blockAt(new Vec3(wx, wy, wz));
    checked++;
    if (!b || b.name !== c.block) missing.push({ x: wx, y: wy, z: wz, block: c.block, got: b ? b.name : 'null' });
  }
  log('Imran', 'ironfarm audit: checked', checked, 'cells, missing', missing.length);
  for (const m of missing.slice(0, 30)) {
    log('Imran', 'ironfarm audit missing:', m.block, 'at', m.y === null ? (m.x + ',?,' + m.z) : posKey(m.x, m.y, m.z), '- found', m.got);
  }
  let fixed = 0;
  if (raselSay && missing.length) {
    for (const m of missing) {
      if (m.y === null) continue;
      if (m.block === 'white_bed') raselSay('/setblock ' + m.x + ' ' + m.y + ' ' + m.z + ' white_bed[facing=north,part=foot]');
      else raselSay('/setblock ' + m.x + ' ' + m.y + ' ' + m.z + ' ' + m.block);
      await sleep(700);
    }
    await sleep(1500);
    for (const m of missing) {
      if (m.y === null) continue;
      const b = bot.blockAt(new Vec3(m.x, m.y, m.z));
      if (b && b.name === m.block) fixed++;
    }
  }
  log('Imran', 'ironfarm audit fixed:', fixed, 'of', missing.length, 'missing cells now present');
  // Gold farm portal cells.
  let lit = 0;
  for (const [x, y, z] of [[98, 67, -42], [99, 67, -42], [98, 67, -38], [99, 67, -38], [98, 66, -42], [98, 68, -38]]) {
    try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.name === 'nether_portal') lit++; } catch (e) {}
  }
  log('Imran', 'goldfarm audit: portal cells lit', lit, 'of 6');
  // Entity scans, 3 rounds over ~2 minutes.
  for (let round = 0; round < 3; round++) {
    const counts = { villager: 0, zombie: 0, iron_golem: 0, zombified_piglin: 0 };
    try {
      for (const e of Object.values(bot.entities)) {
        if (!e || !e.position || e === bot.entity) continue;
        const dFarm = Math.hypot(e.position.x - 84, e.position.z + 48);
        const dGold = Math.hypot(e.position.x - 98, e.position.z + 40);
        if (dFarm < 15 && counts[e.name] !== undefined && e.name !== 'zombified_piglin') counts[e.name]++;
        if (dGold < 15 && e.name === 'zombified_piglin') counts.zombified_piglin++;
      }
    } catch (e) { /* scan is best-effort */ }
    log('Imran', 'audit entities round', round + 1, JSON.stringify(counts));
    if (round < 2) await sleep(60000);
  }
}

let farmAuditTriggered = false;
function startFarmAuditTrigger(bot, say, name) {
  if (process.env.IRONFARM_AUDIT !== '1') return;
  (async () => {
    await sleep(90000);
    if (farmAuditTriggered || !bot.entity || bot.__busyBuild) return;
    farmAuditTriggered = true;
    log(name, 'farm audit trigger (IRONFARM_AUDIT) - auditing now');
    try { await auditFarms(bot, say); } catch (e) { log(name, 'farm audit error:', e.message); }
    log(name, 'farm audit done');
  })();
}

// ---------------- Night Horror Ambience (owner order 2026-12-04) --------
// Runs on Rasel (OP) only. At in-game night (13000-23000 ticks) and only
// while a real player is in the server: spooky vanilla sounds every 45-90 s,
// occasional thunder weather and short darkness pulses, and deep-night
// warning lines rotated between Rasel / Imran / Nabil. Best-effort: every
// step is try/catch and nothing here can crash the bot.
const HORROR_SOUNDS = ['minecraft:entity.warden.heartbeat', 'minecraft:ambient.cave', 'minecraft:entity.warden.distant_anger', 'minecraft:entity.enderman.stare'];
const HORROR_LINES = [
  'Baire kichu ekta hatchhe... shobai druto bunker e dhuko!',
  'Raat govir hochhe - keu bair hobe na, bunker er bhetore thako.',
  'Shunte pachho? Kothao ekta shobdo holo... shobai sabdhan!',
  'Ondhokar ghoniye aschhe - bunker er dorja bondho rakho.',
];
function startHorrorDirector(bot, say, name) {
  let nextSound = 0, nextThunder = 0, nextDark = 0, nextWarn = 0, nextBloodMoon = 0;
  log(name, 'horror director active (night ambience module)');
  const timer = setInterval(() => {
    try {
      if (!bot.entity || !bot.time) return;
      const t = bot.time.timeOfDay;
      if (!(t >= 13000 && t <= 23000)) return;
      const real = Object.keys(bot.players || {}).filter((pn) => !ALL_SET.has(pn));
      if (!real.length) return;
      const now = Date.now();
      if (now >= nextSound) {
        nextSound = now + 45000 + Math.random() * 45000;
        const snd = HORROR_SOUNDS[Math.floor(Math.random() * HORROR_SOUNDS.length)];
        say('/playsound ' + snd + ' master @a');
        log(name, 'horror: played', snd, 'for', real.join(','));
        if (now >= nextThunder && Math.random() < 0.35) { nextThunder = now + 360000; say('/weather thunder 120'); log(name, 'horror: thunder weather set for 120s'); }
        if (now >= nextDark && Math.random() < 0.3) { nextDark = now + 300000; say('/effect give @a minecraft:darkness 4 0 true'); log(name, 'horror: darkness pulse 4s on @a'); }
        if (Math.random() < 0.45) { say('/execute at ' + real[0] + ' run particle minecraft:ash ~ ~1.5 ~ 3 2 3 0.02 30'); log(name, 'horror: ash particles around', real[0]); }
        if (Math.random() < 0.22) { say('/playsound minecraft:entity.lightning_bolt.thunder master @a ~ ~ ~ 0.5 0.6'); log(name, 'horror: distant thunder sound'); }
      }
      if (t >= 17500 && now >= nextBloodMoon) {
        nextBloodMoon = now + 1200000;
        if (Math.random() < 0.55) {
          say('/title @a title {"text":"BLOOD MOON","color":"dark_red","bold":true}');
          say('/title @a subtitle {"text":"Aajker raat shohoor er jonno bipodjonok - shobai sotorko thako!","color":"red"}');
          say('/weather thunder 240');
          say('/effect give @a minecraft:darkness 6 0 true');
          if (BOT_CHAT.Nabil) BOT_CHAT.Nabil('BLOOD MOON uthse! Bahire ber hole nijer dayitte - bunker er kachakachi thako!');
          log(name, 'horror: BLOOD MOON event fired');
        } else {
          log(name, 'horror: blood moon chance passed (no event this night)');
        }
      }
      if (t >= 18000 && now >= nextWarn) {
        nextWarn = now + 180000;
        const speakers = ['Rasel', 'Imran', 'Nabil'];
        const sp = speakers[Math.floor(Math.random() * speakers.length)];
        const line = HORROR_LINES[Math.floor(Math.random() * HORROR_LINES.length)];
        if (BOT_CHAT[sp]) BOT_CHAT[sp](line);
        log(name, 'horror: deep-night warning by', sp, '-', line);
      }
    } catch (e) { /* horror is best-effort */ }
  }, 15000);
  bot.once('end', () => clearInterval(timer));
}

// ---------------- Bunker reset + schematic import (owner order 2026-12-04)
// Env-triggered one-time ops, run by Imran (scanning) with Rasel (OP)
// speaking the commands. BUNKER_RESET=1 wipes the old command-built bunker
// box completely to air (including any barrier / light / structure_void
// blocks) and verifies zero residual blocks. SCHEM_PASTE=<name> loads
// plugins/WorldEdit/schematics/<name>.schem via Rasel's WorldEdit commands
// and pastes it at a cleared footprint east of the compound, then diff-scans
// the area to verify what actually landed and where.
let bunkerOpsDone = false;
function startBunkerOpsTrigger(bot, say, name) {
  const doReset = process.env.BUNKER_RESET === '1';
  const schem = (process.env.SCHEM_PASTE || '').trim();
  if (!doReset && !schem) return;
  (async () => {
    await sleep(process.env.IRONFARM_AUDIT === '1' ? 360000 : 100000);
    if (bunkerOpsDone || !bot.entity) return;
    bunkerOpsDone = true;
    log(name, 'bunker ops trigger - reset:', doReset, 'schem:', schem || '(none)');
    try { await runBunkerOps(bot, say, doReset, schem); } catch (e) { log(name, 'bunker ops error:', e.message); }
    log(name, 'bunker ops done');
  })();
}

async function runBunkerOps(bot, say, doReset, schemName) {
  const raselSay = BOT_CHAT.Rasel;
  if (!raselSay || !Vec3) { log('Imran', 'bunker ops aborted: Rasel offline or Vec3 missing'); return; }
  if (doReset) {
    raselSay('/tp Imran 84 60 -40');
    await sleep(4000);
    raselSay('/fill 76 43 -48 92 55 -32 air');
    await sleep(3000);
    raselSay('/fill 82 44 -49 86 70 -45 air');
    await sleep(3000);
    let residual = 0; const invis = { barrier: 0, light: 0, structure_void: 0 };
    for (let x = 76; x <= 92; x++) for (let y = 43; y <= 55; y++) for (let z = -48; z <= -32; z++) {
      try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.name !== 'air') { residual++; if (Object.prototype.hasOwnProperty.call(invis, b.name)) invis[b.name]++; } } catch (e) { /* unreadable cell */ }
    }
    log('Imran', 'bunker reset verified: residual non-air blocks in old bunker box =', residual, '| invisible types:', JSON.stringify(invis));
    say('Purono bunker puropuri clean kore diyechi - residual block: ' + residual);
  }
  if (schemName) {
    const AX = 125, AZ = -40;
    raselSay('/tp Imran ' + AX + ' 85 ' + AZ);
    await sleep(5000);
    let groundY = -1;
    for (let y = 95; y >= 35; y--) { try { const b = bot.blockAt(new Vec3(AX, y, AZ)); if (b && b.boundingBox === 'block') { groundY = y; break; } } catch (e) { /* keep scanning */ } }
    if (groundY < 0) { log('Imran', 'schem paste aborted: no ground found at', AX, AZ); return; }
    log('Imran', 'schem paste site ground at', AX, AZ, 'is y =', groundY);
    const X0 = AX - 15, X1 = AX + 15, Y0 = groundY - 12, Y1 = groundY + 10, Z0 = AZ - 15, Z1 = AZ + 15;
    const before = new Map();
    for (let x = X0; x <= X1; x++) for (let y = Y0; y <= Y1; y++) for (let z = Z0; z <= Z1; z++) {
      try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.name !== 'air') before.set(x + ',' + y + ',' + z, b.name); } catch (e) { /* skip */ }
    }
    // Schematic facts (parsed from bunker.schem): 15x15x7, Offset [0,0,0],
    // so the min corner lands exactly at Rasel's paste position. Aim: the
    // bunker top (pasteY+6) sits flush at groundY, entrance opening at the
    // surface. Pre-clear exactly that landing box (+1 margin) to air, then
    // paste WITHOUT -a so the schematic's own air carves the rooms hollow
    // (owner adjustment 2026-12-04: offset-matched fill + plain //paste).
    const pasteY = groundY - 6;
    log('Imran', 'schem expected landing box: x', AX + '..' + (AX + 14), '| y', pasteY + '..' + (pasteY + 6), '| z', AZ + '..' + (AZ + 14));
    raselSay('/fill ' + (AX - 1) + ' ' + (pasteY - 1) + ' ' + (AZ - 1) + ' ' + (AX + 15) + ' ' + groundY + ' ' + (AZ + 15) + ' air');
    await sleep(3000);
    raselSay('/tp Rasel ' + AX + ' ' + pasteY + ' ' + AZ);
    await sleep(3000);
    raselSay('//schem load ' + schemName);
    await sleep(2500);
    raselSay('//paste');
    await sleep(6000);
    let changed = 0, inv = 0, minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, minZ = 1e9, maxZ = -1e9;
    for (let x = X0; x <= X1; x++) for (let y = Y0; y <= Y1; y++) for (let z = Z0; z <= Z1; z++) {
      try {
        const b = bot.blockAt(new Vec3(x, y, z));
        const nowName = b ? b.name : 'air';
        const was = before.get(x + ',' + y + ',' + z) || 'air';
        if (nowName !== was && nowName !== 'air') {
          changed++;
          if (nowName === 'barrier' || nowName === 'light' || nowName === 'structure_void') inv++;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
      } catch (e) { /* skip */ }
    }
    if (changed > 0) {
      log('Imran', 'schem paste verified:', changed, 'new blocks | bounds x', minX + '..' + maxX, '| y', minY + '..' + maxY, '| z', minZ + '..' + maxZ, '| invisible-type blocks:', inv);
      log('Imran', 'schem bunker tp point:', Math.round((minX + maxX) / 2), maxY + 2, Math.round((minZ + maxZ) / 2));
      say('Notun schematic bunker paste hoyeche - ' + changed + ' block, coordinates log e diyechi.');
    } else {
      log('Imran', 'schem paste WARNING: 0 new blocks detected - load name or paste position may be wrong');
      say('Schematic paste e somossa - 0 block bosheche, log check korchi.');
    }
  }
}

// ---------------- Ops fix round (owner report follow-up, 2026-12-04) -----
// Env OPS_FIX=1, run once by Imran with Rasel (OP) speaking commands:
//  1) Old bunker recheck from INSIDE: count signature blocks, re-fill the
//     room box + shaft, rescan - settles whether the first reset worked.
//  2) Targeted cleanup of the 78 blocks the buggy farm audit placed at
//     y63..66 over the farm: blind-fill only where no other structure can
//     be (region A); in the quarters/crop overlap (region B) remove only
//     block types those structures never use at that height, log the rest.
//  3) Re-populate the iron farm (villagers + zombie, both persistent) and
//     verify by entity scan.
//  4) FancyNpcs guards at the new schematic bunker gate (east side).
const SPAWN_AT = {};
let opsFixDone = false;
function startOpsFixTrigger(bot, say, name) {
  if (process.env.OPS_FIX !== '1') return;
  (async () => {
    await sleep(75000);
    if (opsFixDone || !bot.entity) return;
    opsFixDone = true;
    log(name, 'ops fix trigger (OPS_FIX) - running');
    try { await runOpsFix(bot, say); } catch (e) { log(name, 'ops fix error:', e.message); }
    log(name, 'ops fix done');
  })();
}

async function runOpsFix(bot, say) {
  if (!Vec3) { log('Imran', 'opsfix aborted: Vec3 missing'); return; }
  const rsay = (m) => { const f = BOT_CHAT.Rasel; if (f) f(m); else log('Imran', 'opsfix: Rasel channel missing for:', m); };
  // Wait until Rasel has been spawned and stable for 40s. Session 2 failed
  // because Rasel's first connection landed in the Aternos lobby and was
  // replaced; a say-channel captured from the dead instance ate every
  // command and Imran scanned unloaded chunks (all-zero false results).
  let waited = 0;
  while (waited < 150000) {
    const at = SPAWN_AT.Rasel || 0;
    if (at && Date.now() - at > 40000) break;
    await sleep(5000); waited += 5000;
  }
  if (!SPAWN_AT.Rasel || Date.now() - SPAWN_AT.Rasel <= 40000) { log('Imran', 'opsfix ABORT: Rasel never became stable'); return; }
  log('Imran', 'opsfix: Rasel stable - starting. Imran at', bot.entity ? bot.entity.position.toString() : 'n/a');
  const tpImran = async (x, y, z) => {
    rsay('/tp Imran ' + x + ' ' + y + ' ' + z);
    for (let i = 0; i < 12; i++) {
      await sleep(1000);
      if (!bot.entity) return false;
      const pp = bot.entity.position;
      if (Math.abs(pp.x - x) < 7 && Math.abs(pp.z - z) < 7) { log('Imran', 'opsfix tp confirmed at', pp.toString()); await sleep(2500); return true; }
    }
    log('Imran', 'opsfix tp NOT confirmed for', x, y, z, '- Imran at', bot.entity ? bot.entity.position.toString() : 'n/a');
    return false;
  };
  const SIG = ['deepslate_tiles', 'deepslate_bricks', 'obsidian', 'iron_door', 'sticky_piston', 'redstone_lamp'];
  const scanBox = (x0, y0, z0, x1, y1, z1, pred) => {
    let n = 0; const by = {};
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
      try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && pred(b.name)) { n++; by[b.name] = (by[b.name] || 0) + 1; } } catch (e) { /* skip */ }
    }
    return { n, by };
  };
  // 1) old bunker recheck (only with a confirmed TP - loaded chunks)
  if (!await tpImran(84, 48, -40)) { log('Imran', 'opsfix ABORT: cannot reach bunker site'); return; }
  const before = scanBox(78, 44, -46, 90, 54, -34, (nm) => SIG.includes(nm));
  log('Imran', 'opsfix bunker recheck BEFORE refill: signature blocks', before.n, JSON.stringify(before.by));
  rsay('/fill 78 44 -46 90 54 -34 air');
  await sleep(3000);
  rsay('/fill 84 45 -47 84 68 -47 air');
  await sleep(3000);
  const afterSig = scanBox(78, 44, -46, 90, 54, -34, (nm) => SIG.includes(nm));
  const afterAll = scanBox(78, 44, -46, 90, 54, -34, (nm) => nm !== 'air');
  log('Imran', 'opsfix bunker recheck AFTER refill: signature blocks', afterSig.n, '| total non-air in room box', afterAll.n, JSON.stringify(afterAll.by));
  // 2) audit-block cleanup
  rsay('/fill 81 63 -53 83 66 -44 air');
  await sleep(2500);
  rsay('/fill 84 63 -53 87 66 -50 air');
  await sleep(2500);
  const AUDIT_TYPES = ['glass', 'white_bed', 'composter', 'lectern', 'blast_furnace'];
  let removedB = 0;
  for (let x = 84; x <= 87; x++) for (let y = 63; y <= 66; y++) for (let z = -49; z <= -44; z++) {
    try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && AUDIT_TYPES.includes(b.name)) { rsay('/setblock ' + x + ' ' + y + ' ' + z + ' air'); removedB++; await sleep(350); } } catch (e) { /* skip */ }
  }
  await sleep(2000);
  const leftA = scanBox(81, 63, -53, 87, 66, -44, (nm) => nm !== 'air');
  log('Imran', 'opsfix audit cleanup: region B blocks removed', removedB, '| non-air left in slab y63..66 over farm:', leftA.n, JSON.stringify(leftA.by));
  say('Audit er bhul block porishkar korlam - bistarito log e ache.');
  // 3) re-populate iron farm (Imran must be at the farm to verify)
  if (!await tpImran(84, 62, -45)) { log('Imran', 'opsfix repopulate: tp to farm NOT confirmed - summoning anyway, scan may be invalid'); }
  const spots = [[84, 60, -45], [84.7, 60, -44.7], [83.3, 60, -44.7]];
  for (const [sx, sy, sz] of spots) { rsay('/summon villager ' + sx + ' ' + sy + ' ' + sz + ' {PersistenceRequired:1b}'); await sleep(2000); }
  rsay('/summon zombie 84 60 -52 {PersistenceRequired:1b,CustomName:\'{"text":"FarmZombie"}\',CustomNameVisible:0b}');
  await sleep(45000);
  const cnt = { villager: 0, zombie: 0, iron_golem: 0 };
  try {
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !e.position) continue;
      if (Math.abs(e.position.x - 84) <= 15 && Math.abs(e.position.z + 48) <= 15 && cnt[e.name] !== undefined) cnt[e.name]++;
    }
  } catch (e) { /* scan best-effort */ }
  log('Imran', 'opsfix repopulate check:', JSON.stringify(cnt));
  // 4) FancyNpcs guards at the new bunker gate (east edge x=140, surface)
  const groundAt = (gx, gz) => { for (let y = 90; y >= 40; y--) { try { const b = bot.blockAt(new Vec3(gx, y, gz)); if (b && b.boundingBox === 'block') return y; } catch (e) { /* keep scanning */ } } return -1; };
  if (!await tpImran(132, 64, -33)) { log('Imran', 'opsfix guards: tp to bunker NOT confirmed - skipping guards'); return; }
  const g1 = groundAt(142, -36), g2 = groundAt(142, -30);
  log('Imran', 'opsfix guard spots ground: (142,-36) y=' + g1, '(142,-30) y=' + g2);
  if (g1 > 0) { rsay('/tp Rasel 142 ' + (g1 + 1) + ' -36'); await sleep(2500); rsay('/npc create BunkerGuard1'); await sleep(2500); }
  if (g2 > 0) { rsay('/tp Rasel 142 ' + (g2 + 1) + ' -30'); await sleep(2500); rsay('/npc create BunkerGuard2'); await sleep(3000); }
  const tab = Object.keys(bot.players || {}).filter((n) => /BunkerGuard/.test(n));
  log('Imran', 'opsfix guards visible in tablist:', JSON.stringify(tab));
}

// ---------------- CrackShot live test (owner order 2026-12-04) -----------
// Env CRACKSHOT_TEST=1, run by Rasel: /shot list, /shot get AK-47, equip the
// newly received item, fire 3 shots, then /tps. Command feedback and errors
// are captured via the server-message listener + the Aternos console log.
let crackshotTestDone = false;
function startCrackshotTest(bot, say, name) {
  if (process.env.CRACKSHOT_TEST !== '1') return;
  (async () => {
    await sleep(120000);
    if (crackshotTestDone || !bot.entity) return;
    crackshotTestDone = true;
    try {
      log(name, 'crackshot test: running /shot list');
      say('/shot list');
      await sleep(5000);
      const beforeSlots = new Set((bot.inventory ? bot.inventory.items() : []).map((i) => i.slot));
      say('/shot get AK-47');
      await sleep(4000);
      const after = bot.inventory ? bot.inventory.items() : [];
      log(name, 'crackshot test: inventory after get:', JSON.stringify(after.map((i) => i.name)));
      const gun = after.find((i) => !beforeSlots.has(i.slot)) || null;
      if (gun) {
        await bot.equip(gun, 'hand');
        log(name, 'crackshot test: equipped', gun.name, '- firing 3 shots');
        for (let k = 0; k < 3; k++) { try { bot.activateItem(); } catch (e) { /* ignore */ } await sleep(700); try { bot.deactivateItem(); } catch (e) { /* ignore */ } await sleep(900); }
      } else {
        log(name, 'crackshot test: no new weapon item appeared in inventory');
      }
      await sleep(2000);
      say('/tps');
      await sleep(4000);
      log(name, 'crackshot test: done');
    } catch (e) { log(name, 'crackshot test error:', e.message); }
  })();
}

// ---------------- Iron farm zombie fix (follow-up 2026-12-04) -----------
// Env ZOMBIE_FIX=1, run by Imran: the re-populated FarmZombie was summoned
// (server-confirmed) but a scan 45s later found 0 - most likely it burned
// in daylight, since the cage top lets sky light through. This time the
// zombie wears an iron helmet (armoured mobs do not burn) and the check
// waits a full 60s before scanning.
let zombieFixDone = false;
function startZombieFixTrigger(bot, say, name) {
  if (process.env.ZOMBIE_FIX !== '1') return;
  (async () => {
    await sleep(60000);
    if (zombieFixDone || !bot.entity) return;
    zombieFixDone = true;
    log(name, 'zombie fix trigger (ZOMBIE_FIX) - running');
    try { await runZombieFix(bot, say); } catch (e) { log(name, 'zombiefix error:', e.message); }
    log(name, 'zombiefix done');
  })();
}

async function runZombieFix(bot, say) {
  if (!Vec3) { log('Imran', 'zombiefix aborted: Vec3 missing'); return; }
  const rsay = (m) => { const f = BOT_CHAT.Rasel; if (f) f(m); else log('Imran', 'zombiefix: Rasel channel missing'); };
  let waited = 0;
  while (waited < 150000) {
    const at = SPAWN_AT.Rasel || 0;
    if (at && Date.now() - at > 40000) break;
    await sleep(5000); waited += 5000;
  }
  if (!SPAWN_AT.Rasel || Date.now() - SPAWN_AT.Rasel <= 40000) { log('Imran', 'zombiefix ABORT: Rasel never became stable'); return; }
  rsay('/tp Imran 84 62 -45');
  let ok = false;
  for (let i = 0; i < 12; i++) {
    await sleep(1000);
    if (!bot.entity) break;
    const pp = bot.entity.position;
    if (Math.abs(pp.x - 84) < 7 && Math.abs(pp.z + 45) < 7) { ok = true; break; }
  }
  log('Imran', 'zombiefix tp to farm confirmed:', ok);
  if (!ok) return;
  await sleep(2500);
  rsay('/summon zombie 84 60 -52 {PersistenceRequired:1b,CanPickUpLoot:0b,CustomName:\'{"text":"FarmZombie"}\',CustomNameVisible:0b,ArmorItems:[{},{},{},{id:"minecraft:iron_helmet",count:1}]}');
  await sleep(60000);
  const cnt = { villager: 0, zombie: 0, iron_golem: 0 };
  try {
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !e.position) continue;
      if (Math.abs(e.position.x - 84) <= 15 && Math.abs(e.position.z + 48) <= 15 && cnt[e.name] !== undefined) cnt[e.name]++;
    }
  } catch (e) { /* scan best-effort */ }
  log('Imran', 'zombiefix check:', JSON.stringify(cnt));
}

// ---------------- Iron farm zombie fix v2 (prepared 2026-12-04) ---------
// Env ZOMBIE_FIX2=1, run by Imran. The helmet zombie also vanished within
// 60s, so v2 removes every damage/escape route at once: plug floor gaps,
// seal wall gaps with glass (fill ... replace air only), put a solid roof
// block over the zombie cell, then summon with Invulnerable + Persistence.
let zombieFix2Done = false;
function startZombieFix2Trigger(bot, say, name) {
  if (process.env.ZOMBIE_FIX2 !== '1') return;
  (async () => {
    await sleep(60000);
    if (zombieFix2Done || !bot.entity) return;
    zombieFix2Done = true;
    log(name, 'zombie fix v2 trigger (ZOMBIE_FIX2) - running');
    try { await runZombieFix2(bot, say); } catch (e) { log(name, 'zombiefix2 error:', e.message); }
    log(name, 'zombiefix2 done');
  })();
}

async function runZombieFix2(bot, say) {
  if (!Vec3) { log('Imran', 'zombiefix2 aborted: Vec3 missing'); return; }
  const rsay = (m) => { const f = BOT_CHAT.Rasel; if (f) f(m); else log('Imran', 'zombiefix2: Rasel channel missing'); };
  let waited = 0;
  while (waited < 150000) {
    const at = SPAWN_AT.Rasel || 0;
    if (at && Date.now() - at > 40000) break;
    await sleep(5000); waited += 5000;
  }
  if (!SPAWN_AT.Rasel || Date.now() - SPAWN_AT.Rasel <= 40000) { log('Imran', 'zombiefix2 ABORT: Rasel never became stable'); return; }
  rsay('/tp Imran 84 62 -45');
  let ok = false;
  for (let i = 0; i < 12; i++) {
    await sleep(1000);
    if (!bot.entity) break;
    const pp = bot.entity.position;
    if (Math.abs(pp.x - 84) < 7 && Math.abs(pp.z + 45) < 7) { ok = true; break; }
  }
  log('Imran', 'zombiefix2 tp to farm confirmed:', ok);
  if (!ok) return;
  await sleep(2500);
  rsay('/fill 83 59 -53 85 59 -51 stone replace air');
  await sleep(1500);
  rsay('/fill 83 60 -53 85 61 -51 glass replace air');
  await sleep(1500);
  rsay('/setblock 84 60 -52 air');
  await sleep(800);
  rsay('/setblock 84 61 -52 air');
  await sleep(800);
  rsay('/setblock 84 62 -52 stone');
  await sleep(1500);
  rsay('/summon zombie 84 60 -52 {PersistenceRequired:1b,Invulnerable:1b,CanPickUpLoot:0b,CustomName:\'{"text":"FarmZombie"}\',CustomNameVisible:0b,ArmorItems:[{},{},{},{id:"minecraft:iron_helmet",count:1}]}');
  await sleep(60000);
  const cnt = { villager: 0, zombie: 0, iron_golem: 0 };
  try {
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !e.position) continue;
      if (Math.abs(e.position.x - 84) <= 15 && Math.abs(e.position.z + 48) <= 15 && cnt[e.name] !== undefined) cnt[e.name]++;
    }
  } catch (e) { /* scan best-effort */ }
  log('Imran', 'zombiefix2 check:', JSON.stringify(cnt));
}

// ---------------- Full server fix session (owner order 2026-12-04 22:32) -
// Env FULL_FIX=1, run by Imran with Rasel (OP) speaking commands, in order:
//  1) LuckPerms grants so normal players can use CrackShot / Jobs / EliteMobs
//  2) Re-run the command-built structures' build pass (fills missing cells)
//  3) Quarters slab cleanup (the leftover audit blocks)
//  4) Zombie fix v2 (sealed cage + Invulnerable zombie) via runZombieFix2
//  5) WorldGuard regions + flags on the five key structures
//  6) Invisible-block purge (barrier / light / structure_void) in 6 areas
//  7) Guard entity check at the new bunker + bunker block census
//  8) Rasel /tps
let fullFixDone = false;
function startFullFixTrigger(bot, say, name) {
  if (process.env.FULL_FIX !== '1') return;
  (async () => {
    await sleep(90000);
    if (fullFixDone || !bot.entity) return;
    fullFixDone = true;
    log(name, 'full fix trigger (FULL_FIX) - running');
    try { await runFullFix(bot, say); } catch (e) { log(name, 'fullfix error:', e.message); }
    log(name, 'fullfix done');
  })();
}

async function runFullFix(bot, say) {
  if (!Vec3) { log('Imran', 'fullfix aborted: Vec3 missing'); return; }
  const rsay = (m) => { const f = BOT_CHAT.Rasel; if (f) f(m); else log('Imran', 'fullfix: Rasel channel missing for:', m); };
  let waited = 0;
  while (waited < 150000) {
    const at = SPAWN_AT.Rasel || 0;
    if (at && Date.now() - at > 40000) break;
    await sleep(5000); waited += 5000;
  }
  if (!SPAWN_AT.Rasel || Date.now() - SPAWN_AT.Rasel <= 40000) { log('Imran', 'fullfix ABORT: Rasel never became stable'); return; }
  const tpImran = async (x, y, z) => {
    rsay('/tp Imran ' + x + ' ' + y + ' ' + z);
    for (let i = 0; i < 12; i++) {
      await sleep(1000);
      if (!bot.entity) return false;
      const pp = bot.entity.position;
      if (Math.abs(pp.x - x) < 7 && Math.abs(pp.z - z) < 7) { await sleep(2500); return true; }
    }
    log('Imran', 'fullfix tp NOT confirmed for', x, y, z);
    return false;
  };
  const scanBox = (x0, y0, z0, x1, y1, z1, pred) => {
    let n = 0; const by = {};
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
      try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && pred(b.name)) { n++; by[b.name] = (by[b.name] || 0) + 1; } } catch (e) { /* skip */ }
    }
    return { n, by };
  };
  // 1) LuckPerms grants for normal players
  for (const node of ['crackshot.*', 'jobs.*', 'elitemobs.*']) {
    rsay('/lp group default permission set ' + node + ' true');
    await sleep(900);
  }
  log('Imran', 'fullfix lp grants sent: crackshot.* jobs.* elitemobs.* -> group default');
  // 2) structure repair pass (places only missing cells, then verifies)
  for (const kind of ['goldfarm', 'mobgrinder', 'cropfarm', 'quarters']) {
    try { const r = await buildStructure(bot, kind, say); log('Imran', 'fullfix repair', kind, JSON.stringify(r || {})); }
    catch (e) { log('Imran', 'fullfix repair', kind, 'error:', e.message); }
    await sleep(2000);
  }
  // 3) quarters slab cleanup - remove audit debris, protect real structure
  if (await tpImran(84, 62, -45)) {
    const TYPES = ['stone_bricks', 'oak_planks', 'oak_fence'];
    let removed = 0;
    for (let x = 81; x <= 87; x++) for (let y = 63; y <= 66; y++) for (let z = -53; z <= -44; z++) {
      try {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b || !TYPES.includes(b.name)) continue;
        const below = bot.blockAt(new Vec3(x, y - 1, z));
        const floating = !below || below.name === 'air';
        if (x <= 83 || z <= -50 || floating) { rsay('/setblock ' + x + ' ' + y + ' ' + z + ' air'); removed++; await sleep(300); }
      } catch (e) { /* skip */ }
    }
    await sleep(1500);
    const left = scanBox(81, 63, -53, 87, 66, -44, (nm) => nm !== 'air');
    log('Imran', 'fullfix slab cleanup: removed', removed, '| non-air left in slab:', left.n, JSON.stringify(left.by));
  }
  // 4) zombie fix v2 (sealed cage + invulnerable zombie)
  try { await runZombieFix2(bot, say); } catch (e) { log('Imran', 'fullfix zombiefix2 error:', e.message); }
  // 5) WorldGuard regions on the five key structures
  const REGIONS = [
    ['bunker_new', [123, 50, -42], [141, 70, -24]],
    ['ironfarm', [80, 58, -54], [88, 66, -43]],
    ['goldfarm', [95, 58, -45], [103, 72, -34]],
    ['quarters', [83, 58, -50], [90, 68, -43]],
    ['grinder', [89, 58, -42], [95, 73, -35]],
  ];
  for (const [rn, p1, p2] of REGIONS) {
    rsay('//pos1 ' + p1.join(','));
    await sleep(600);
    rsay('//pos2 ' + p2.join(','));
    await sleep(600);
    rsay('/rg define ' + rn);
    await sleep(900);
    rsay('/rg flag ' + rn + ' creeper-explosion deny');
    await sleep(600);
    rsay('/rg flag ' + rn + ' tnt deny');
    await sleep(600);
    rsay('/rg flag ' + rn + ' build deny');
    await sleep(600);
    rsay('/rg addmember ' + rn + ' Imran');
    await sleep(600);
    rsay('/rg addowner ' + rn + ' ADMIN_NILOY');
    await sleep(600);
    log('Imran', 'fullfix wg region sent:', rn);
  }
  // 6) invisible-block purge in six areas
  const INVIS_TYPES = ['barrier', 'light', 'structure_void'];
  const AREAS = [
    ['bunker_new', [132, 64, -33], [124, 54, -41, 140, 62, -25]],
    ['spawn', [-66, 66, -40], [-81, 58, -55, -51, 78, -25]],
    ['quarters', [86, 66, -46], [84, 60, -49, 89, 65, -44]],
    ['ironfarm', [84, 62, -45], [81, 60, -53, 87, 62, -44]],
    ['goldfarm', [98, 66, -40], [96, 60, -44, 102, 69, -35]],
    ['grinder', [92, 71, -38], [90, 60, -41, 94, 70, -36]],
  ];
  for (const [label, tp, bx] of AREAS) {
    if (!await tpImran(tp[0], tp[1], tp[2])) { log('Imran', 'fullfix invis', label, 'skipped - tp failed'); continue; }
    const before = scanBox(bx[0], bx[1], bx[2], bx[3], bx[4], bx[5], (nm) => INVIS_TYPES.includes(nm));
    if (before.n > 0) {
      for (const t of INVIS_TYPES) {
        if (before.by[t]) { rsay('/fill ' + bx[0] + ' ' + bx[1] + ' ' + bx[2] + ' ' + bx[3] + ' ' + bx[4] + ' ' + bx[5] + ' air replace ' + t); await sleep(1200); }
      }
      await sleep(1000);
    }
    const after = scanBox(bx[0], bx[1], bx[2], bx[3], bx[4], bx[5], (nm) => INVIS_TYPES.includes(nm));
    log('Imran', 'fullfix invis', label, ': before', before.n, JSON.stringify(before.by), '-> after', after.n, JSON.stringify(after.by));
    if (label === 'bunker_new') {
      const census = scanBox(bx[0], bx[1], bx[2], bx[3], bx[4], bx[5], (nm) => nm !== 'air');
      log('Imran', 'fullfix bunker census: non-air blocks in paste bounds =', census.n);
    }
  }
  // 7) guard entity check
  if (await tpImran(132, 64, -33)) {
    const seen = [];
    try {
      for (const e of Object.values(bot.entities || {})) {
        if (!e || !e.position) continue;
        const d = e.position.distanceTo(bot.entity.position);
        if (d < 25 && (e.username || e.name)) seen.push((e.username || e.name) + '@' + Math.round(d) + 'm');
      }
    } catch (e) { /* best effort */ }
    log('Imran', 'fullfix entities near bunker:', JSON.stringify(seen));
  }
  // 8) TPS via Rasel
  rsay('/tps');
  await sleep(4000);
  log('Imran', 'fullfix main sequence complete');
}

// ---------------- Normal-player plugin test (owner order 2026-12-04) ----
// Env PLAYER_TEST=1, run by Sabbir (a NON-OP citizen bot): tries the exact
// commands normal players use - /shot list, /shot get, /jobs, /elitemobs -
// with MSG_CAPTURE=1 his message feed shows grants vs permission denials.
let playerTestDone = false;
function startPlayerTestTrigger(bot, say, name) {
  if (process.env.PLAYER_TEST !== '1') return;
  (async () => {
    await sleep(600000);
    if (playerTestDone || !bot.entity) return;
    playerTestDone = true;
    log(name, 'player test trigger (PLAYER_TEST) - running as non-OP citizen');
    const cmds = ['/shot list', '/shot get AK-47', '/jobs browse', '/jobs join farmer', '/elitemobs', '/spawn'];
    for (const c of cmds) {
      try { say(c); log(name, 'player test sent:', c); } catch (e) { /* ignore */ }
      await sleep(6000);
    }
    log(name, 'player test done');
  })();
}

// ---------------- Cinematic horror decor (owner order 2026-12-04 22:37) --
// Env DECOR=1, run by Imran; Rasel (OP) speaks the commands so every placed
// block leaves "Changed the block" feedback. Weathered paths between the
// bunker, quarters and farms; bunker-edge dressing; soul-lantern lamp
// posts; covered-campfire smoke; warning signs; scattered props.
let decorDone = false;
function startDecorTrigger(bot, say, name) {
  if (process.env.DECOR !== '1') return;
  (async () => {
    await sleep(120000);
    // Patch 32 - if a FULL_FIX run shares this boot, wait for it to finish
    // first: both routines drive Imran's teleports and Rasel's queue.
    if (process.env.FULL_FIX === '1') {
      let w = 0;
      while (!fullFixDone && w < 1500000) { await sleep(20000); w += 20000; }
      log(name, 'decor: fullfix finished (or timed out) - starting decor');
    }
    if (decorDone || !bot.entity) return;
    decorDone = true;
    log(name, 'decor trigger (DECOR) - running');
    try { await runDecor(bot, say); } catch (e) { log(name, 'decor error:', e.message); }
    log(name, 'decor done');
  })();
}

async function runDecor(bot, say) {
  if (!Vec3) { log('Imran', 'decor aborted: Vec3 missing'); return; }
  const rsay = (m) => { const f = BOT_CHAT.Rasel; if (f) f(m); else log('Imran', 'decor: Rasel channel missing for:', m); };
  let waited = 0;
  while (waited < 150000) {
    const at = SPAWN_AT.Rasel || 0;
    if (at && Date.now() - at > 40000) break;
    await sleep(5000); waited += 5000;
  }
  if (!SPAWN_AT.Rasel || Date.now() - SPAWN_AT.Rasel <= 40000) { log('Imran', 'decor ABORT: Rasel never became stable'); return; }
  const hash = (x, z) => { let h = (x * 374761393 + z * 668265263) ^ 0x5bf03635; h = (h ^ (h >> 13)) * 1274126177; return (((h ^ (h >> 16)) >>> 0) % 100) / 100; };
  const groundY = (x, z) => {
    for (let y = 84; y >= 48; y--) {
      try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.name !== 'air' && !b.name.includes('leaves') && !b.name.includes('log')) return y; } catch (e) { return -1; }
    }
    return -1;
  };
  const tpNear = async (x, z) => {
    const gy = groundY(x, z);
    rsay('/tp Imran ' + x + ' ' + ((gy > 0 ? gy : 66) + 2) + ' ' + z);
    await sleep(2600);
  };
  const setb = async (x, y, z, block, ms) => { rsay('/setblock ' + x + ' ' + y + ' ' + z + ' ' + block); await sleep(ms || 240); };
  const counts = { path: 0, pathSkip: 0, lamps: 0, ring: 0, torchesPurged: 0, props: 0, signs: 0, smoke: 0 };

  // -- torch purge around the bunker (dim the copy-paste brightness) ------
  await tpNear(132, -33);
  for (let x = 120; x <= 145; x++) for (let y = 56; y <= 74; y++) for (let z = -45; z <= -22; z++) {
    try { const b = bot.blockAt(new Vec3(x, y, z)); if (b && (b.name === 'torch' || b.name === 'wall_torch')) { await setb(x, y, z, 'air', 150); counts.torchesPurged++; } } catch (e) { /* skip */ }
  }
  log('Imran', 'decor torches purged near bunker:', counts.torchesPurged);

  // -- weathered paths ------------------------------------------------------
  const PATH_MATS = ['cobblestone', 'cobblestone', 'mossy_cobblestone', 'gravel', 'coarse_dirt'];
  const REPLACEABLE = ['grass_block', 'dirt', 'coarse_dirt', 'gravel', 'stone', 'sand', 'podzol', 'dirt_path', 'moss_block'];
  const segments = [
    [[134, -33], [100, -40]],
    [[100, -40], [88, -44]],
    [[95, -41], [92, -38]],
  ];
  const pathPts = [];
  for (const [[x0, z0], [x1, z1]] of segments) {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(z1 - z0));
    let sinceTp = 99;
    for (let i = 0; i <= steps; i++) {
      const cx = Math.round(x0 + (x1 - x0) * i / steps);
      const cz = Math.round(z0 + (z1 - z0) * i / steps);
      if (sinceTp > 11) { await tpNear(cx, cz); sinceTp = 0; }
      sinceTp++;
      const dx = Math.sign(x1 - x0), dz = Math.sign(z1 - z0);
      const offs = (Math.abs(dx) >= Math.abs(dz)) ? [[0, 0], [0, 1]] : [[0, 0], [1, 0]];
      for (const [ox, oz] of offs) {
        const px = cx + ox, pz = cz + oz;
        const gy = groundY(px, pz);
        if (gy < 0) { counts.pathSkip++; continue; }
        let cur = null;
        try { cur = bot.blockAt(new Vec3(px, gy, pz)); } catch (e) { /* skip */ }
        if (!cur || !REPLACEABLE.includes(cur.name)) { counts.pathSkip++; continue; }
        const mat = PATH_MATS[Math.floor(hash(px, pz) * PATH_MATS.length)];
        await setb(px, gy, pz, mat);
        counts.path++;
        if (ox === 0 && oz === 0) pathPts.push([px, gy, pz]);
      }
    }
  }
  log('Imran', 'decor path placed:', counts.path, 'skipped:', counts.pathSkip);

  // -- lamp posts along the path (some broken) ------------------------------
  for (let i = 6; i < pathPts.length; i += 13) {
    const [px, gy, pz] = pathPts[i];
    await tpNear(px, pz);
    if (hash(px, pz + 7) < 0.3) {
      await setb(px, gy + 1, pz, 'oak_fence');
      await setb(px, gy + 1, pz + 1, 'redstone_torch');
      counts.lamps++;
    } else {
      await setb(px, gy + 1, pz, 'oak_fence');
      await setb(px, gy + 2, pz, 'oak_fence');
      await setb(px, gy + 3, pz, 'soul_lantern');
      counts.lamps++;
    }
  }
  log('Imran', 'decor lamp posts:', counts.lamps);

  // -- bunker ring dressing ---------------------------------------------------
  await tpNear(132, -33);
  for (let x = 122; x <= 142; x++) for (let z = -43; z <= -23; z++) {
    const inner = (x >= 125 && x <= 139 && z >= -40 && z <= -26);
    if (inner) continue;
    const h = hash(x * 3, z * 5);
    if (h > 0.30) continue;
    const gy = groundY(x, z);
    if (gy < 0) continue;
    if (h < 0.10) { await setb(x, gy + 1, z, 'cracked_stone_bricks'); if (h < 0.04) await setb(x, gy + 2, z, 'cracked_stone_bricks'); }
    else if (h < 0.16) await setb(x, gy + 1, z, 'iron_bars');
    else if (h < 0.22) await setb(x, gy + 1, z, 'dead_bush');
    else await setb(x, gy + 1, z, 'cobweb');
    counts.ring++;
  }
  // redstone torches at the gate
  for (const [gx, gz] of [[141, -35], [141, -31], [143, -33]]) {
    const gy = groundY(gx, gz);
    if (gy > 0) { await setb(gx, gy + 1, gz, 'redstone_torch'); counts.ring++; }
  }
  log('Imran', 'decor bunker ring props:', counts.ring);

  // -- covered campfire smoke (gate + quarters front) -------------------------
  for (const [sx, sz] of [[141, -33], [85, -43]]) {
    await tpNear(sx, sz);
    const gy = groundY(sx, sz);
    if (gy < 0) continue;
    await setb(sx, gy - 1, sz, 'campfire');
    await setb(sx, gy, sz, 'iron_trapdoor');
    counts.smoke++;
    log('Imran', 'decor smoke spot at', sx, gy, sz);
  }

  // -- warning signs ------------------------------------------------------------
  const signAt = async (sx, sz, lines) => {
    await tpNear(sx, sz);
    const gy = groundY(sx, sz);
    if (gy < 0) return;
    await setb(sx, gy + 1, sz, 'oak_sign');
    const msgs = lines.map((t) => '\'"{\\"text\\":\\"' + t + '\\"}"\'').join(',');
    rsay('/data merge block ' + sx + ' ' + (gy + 1) + ' ' + sz + ' {front_text:{messages:[' + msgs + ']}}');
    await sleep(900);
    counts.signs++;
    log('Imran', 'decor sign placed at', sx, gy + 1, sz, ':', lines[0]);
  };
  await signAt(141, -34, ['RESTRICTED ZONE', 'SECTOR-09', 'QUARANTINE', '']);
  await signAt(108, -39, ['DO NOT GO OUT', 'AFTER DARK', '', '']);
  await signAt(87, -43, ['SECTOR-09', 'KEEP OUT', '', '']);

  // -- scattered props along the path ------------------------------------------
  for (let i = 3; i < pathPts.length; i += 7) {
    const [px, gy, pz] = pathPts[i];
    const side = hash(px, pz) < 0.5 ? 1 : -1;
    const bx = px + side * 2, bz = pz + side;
    const by = groundY(bx, bz);
    if (by < 0) continue;
    const h = hash(bx * 7, bz * 3);
    await tpNear(bx, bz);
    if (h < 0.4) await setb(bx, by + 1, bz, 'barrel');
    else if (h < 0.7) await setb(bx, by + 1, bz, 'cobweb');
    else await setb(bx, by, bz, 'redstone_wire');
    counts.props++;
  }
  log('Imran', 'decor scattered props:', counts.props);
  rsay('/tps');
  await sleep(4000);
  log('Imran', 'decor counts:', JSON.stringify(counts));
}

function aliveBehavior(name) {
  const role = ROLE_OF[name] || 'citizen';
  return (bot, say) => async () => {
    say(`${name} duty te achi.`);
    if (name === 'Rasel') startSetupSequence(bot, say);
    if (role === 'police') { startPoliceDuty(bot, say, name); startPatrolScan(bot, say, name); }
    if (role === 'builder') { startBuilderDuty(bot, say, name); startCleanupSweep(bot, say, name); }
    if (name === 'Imran') startRepairDuty(bot, say, name); // role lock: Imran alone builds and repairs; police/citizens never touch blocks
    if (name === 'Imran') startIronFarmAutoTrigger(bot, say, name); // no-op unless IRONFARM_ONCE=1
    if (name === 'Imran') startBuildOnceTrigger(bot, say, name); // no-op unless BOT_BUILD_ONCE is set
    if (name === 'Imran') startFarmAuditTrigger(bot, say, name); // no-op unless IRONFARM_AUDIT=1
    SPAWN_AT[name] = Date.now();
    if (name === 'Imran') startBunkerOpsTrigger(bot, say, name); // no-op unless BUNKER_RESET=1 / SCHEM_PASTE set
    if (name === 'Imran') startOpsFixTrigger(bot, say, name); // no-op unless OPS_FIX=1
    if (name === 'Rasel') startCrackshotTest(bot, say, name); // no-op unless CRACKSHOT_TEST=1
    if (name === 'Imran') startZombieFixTrigger(bot, say, name); // no-op unless ZOMBIE_FIX=1
    if (name === 'Imran') startZombieFix2Trigger(bot, say, name); // no-op unless ZOMBIE_FIX2=1
    if (name === 'Imran') startFullFixTrigger(bot, say, name); // no-op unless FULL_FIX=1
    if (name === 'Sabbir') startPlayerTestTrigger(bot, say, name); // no-op unless PLAYER_TEST=1
    if (name === 'Imran') startDecorTrigger(bot, say, name); // no-op unless DECOR=1
    if (name === 'Rasel') startHorrorDirector(bot, say, name); // night horror ambience
    // Weather reaction: rain sends the bot under cover at the compound,
    // with an occasional natural comment (5-minute per-bot cooldown).
    let lastRainLine = 0;
    try {
      bot.on('rain', () => {
        try {
          if (bot.rainState) {
            bot.__shelter = true;
            if (Date.now() - lastRainLine > 300000 && Math.random() < 0.6) {
              lastRainLine = Date.now();
              say(RAIN_LINES[Math.floor(Math.random() * RAIN_LINES.length)]);
            }
          } else {
            bot.__shelter = false;
          }
        } catch (e) { /* weather is best-effort */ }
      });
    } catch (e) { /* no weather events on this version */ }
    const patrolOffsets = [[14, 0], [0, 14], [-14, 0], [0, -14], [10, 10], [-10, -10], [18, -6], [-6, 18]];
    let patrolIdx = Math.floor(Math.random() * patrolOffsets.length);
    let lastDialogue = 0;
    while (bot.entity) {
      await sleep(10000 + Math.random() * 8000);
      if (!bot.entity) break;
      if (bot.__busyBuild) continue; // do not wander off mid-build
      if (bot.__follow) continue; // the follow engine owns movement right now
      // Daily routine: morning work, midday plaza, night quarters/bunker
      // (police keep patrolling). On a phase change, Rasel teleports the
      // bot to its phase centre if it is far away - no long stuck walks.
      try {
        const phase = routinePhase(bot);
        if (phase !== bot.__phase) {
          const firstPhase = !bot.__phase;
          bot.__phase = phase;
          bot.__center = phaseCenterFor(role, phase);
          log(name, 'routine:', phase, '- centre', bot.__center.x + ',' + bot.__center.z);
          if (phase === 'morning' && bot.isSleeping) { try { await bot.wake(); } catch (e) {} }
          if (!firstPhase && bot.entity) {
            const pos = bot.entity.position;
            if (Math.hypot(pos.x - bot.__center.x, pos.z - bot.__center.z) > 40 && BOT_CHAT.Rasel) {
              BOT_CHAT.Rasel('/tp ' + name + ' ' + bot.__center.x + ' 72 ' + bot.__center.z);
              await sleep(2500);
            }
          }
        }
        if (bot.__shelter) bot.__center = { x: COMPOUND.x, z: COMPOUND.z };
        // Night rest for non-police: sleep in a quarters bed when one is
        // within reach; otherwise rest quietly at the centre.
        if (bot.__phase === 'night' && role !== 'police') {
          if (bot.isSleeping) continue;
          try {
            const pos = bot.entity.position;
            let bed = null;
            for (let dx = -4; dx <= 4 && !bed; dx++) for (let dz = -4; dz <= 4 && !bed; dz++) for (let dy = -1; dy <= 1 && !bed; dy++) {
              const b = bot.blockAt(pos.offset(dx, dy, dz));
              if (b && b.name === 'white_bed') bed = b;
            }
            if (bed) { await bot.sleep(bed).catch(() => {}); if (bot.isSleeping) continue; }
          } catch (e) { /* rest standing if no bed works */ }
        }
      } catch (e) { /* routine is best-effort */ }
      try {
        // Glance at a nearby player now and then.
        const players = Object.values(bot.players)
          .filter((p) => p && p.entity && !ALL_SET.has(p.username));
        if (players.length && Math.random() < 0.45) {
          const p = players[Math.floor(Math.random() * players.length)];
          await bot.lookAt(p.entity.position.offset(0, 1.6, 0)).catch(() => {});
          // Micro-behaviour: a quick sneak "hello" when a player is close.
          try {
            if (p.entity.position.distanceTo(bot.entity.position) < 4.5
                && Date.now() - (bot.__lastSneak || 0) > 60000) {
              bot.__lastSneak = Date.now();
              bot.setControlState('sneak', true);
              setTimeout(() => { try { bot.setControlState('sneak', false); } catch (e) {} }, 900);
            }
          } catch (e) { /* sneak is best-effort */ }
          await sleep(1200);
        }
        if (!bot.entity) break;
        // Natural rhythm: sometimes stay put and just look around slowly
        // instead of marching to a new target like a robot.
        if (role === 'citizen' && Math.random() < 0.25) {
          for (let g = 0; g < 3 && bot.entity; g++) {
            const gp = bot.entity.position.offset((Math.random() - 0.5) * 16, 1.5, (Math.random() - 0.5) * 16);
            await bot.lookAt(gp).catch(() => {});
            await sleep(1400 + Math.random() * 1200);
          }
          continue;
        }
        // Role-based movement target: police patrol the streets around the
        // city anchor, citizens wander the city/farm/factory area, the
        // builder stays near the build zone.
        let target;
        let maxMs = 3500;
        if (role === 'police') {
          const [ox, oz] = patrolOffsets[patrolIdx % patrolOffsets.length];
          patrolIdx++;
          target = { x: CITY_ANCHOR.x + ox, z: CITY_ANCHOR.z + oz };
          maxMs = 7000;
          log(name, 'PATROL -> point', patrolIdx, 'at', Math.round(target.x) + ',' + Math.round(target.z));
        } else if (role === 'builder') {
          const c = bot.__center || CITY_ANCHOR;
          target = {
            x: c.x + (Math.random() - 0.5) * 18,
            z: c.z + (Math.random() - 0.5) * 18,
          };
        } else {
          const c = bot.__center || CITY_ANCHOR;
          target = {
            x: c.x + (Math.random() - 0.5) * 28,
            z: c.z + (Math.random() - 0.5) * 28,
          };
        }
        await walkToward(bot, target, { maxMs, stopDist: 1.6 });
        // Bot-to-bot banter: one bot starts a short exchange, the named
        // bot answers a few seconds later. Server-wide cooldown ~2 min.
        const bnow = Date.now();
        if (pendingBanter && pendingBanter.to === name && bnow - pendingBanter.at < 25000) {
          pendingBanter = null;
          lastBanterAt = bnow;
          say(BANTER_REPLIES[Math.floor(Math.random() * BANTER_REPLIES.length)]);
        } else if (!pendingBanter && bnow - lastBanterAt > 140000 && Math.random() < 0.22) {
          const others = ALL_BOT_NAMES.filter((n) => n !== name);
          const other = others[Math.floor(Math.random() * others.length)];
          pendingBanter = { to: other, at: bnow };
          lastBanterAt = bnow;
          say(other + ', ' + BANTER_LINES[Math.floor(Math.random() * BANTER_LINES.length)]);
        }
        // Occasional role-play line (at most ~once a minute per bot).
        const now = Date.now();
        if (now - lastDialogue > 65000 && Math.random() < 0.35) {
          lastDialogue = now;
          if (role === 'builder') say('Farm ba factory banate chaile !build farm / !build factory lekho. Khoti hole !repair lekho, thik hoye jabe.');
          else if (role === 'citizen') {
            // Cinematic reaction: a hostile nearby triggers an alert line.
            let danger = false;
            try {
              for (const e of Object.values(bot.entities)) {
                if (e && e.position && e !== bot.entity && HOSTILES.has(e.name)
                    && e.position.distanceTo(bot.entity.position) < 12) { danger = true; break; }
              }
            } catch (e) { /* entities scan is best-effort */ }
            if (danger) say(ALERT_LINES[Math.floor(Math.random() * ALERT_LINES.length)]);
            else if (isNight(bot) && Math.random() < 0.5) say(NIGHT_LINES[Math.floor(Math.random() * NIGHT_LINES.length)]);
            else {
              let line = LINES[Math.floor(Math.random() * LINES.length)];
              if (line === bot.__lastCitizenLine) line = LINES[(LINES.indexOf(line) + 1) % LINES.length];
              bot.__lastCitizenLine = line;
              say(line);
            }
          }
        }
      } catch (e) { /* next cycle */ }
    }
  };
}

// ---------------- Safety supervisor ----------------
// Every 5 s: derive real-player presence from any connected bot; every 25 s
// (when no bot is connected) ping the server status instead. Enforces the
// gate on live bots: anyone not allowed online is disconnected with the
// reason logged. Bots that are offline re-check via their reconnect loop.
if (!SAFETY_OFF) {
  setInterval(() => {
    try {
      const liveNames = Object.keys(LIVE_BOTS);
      if (liveNames.length) {
        const real = new Set();
        for (const n of liveNames) {
          const b = LIVE_BOTS[n];
          if (!b || !b.players) continue;
          for (const pn of Object.keys(b.players)) if (!ALL_SET.has(pn)) real.add(pn);
        }
        if (real.size) {
          SAFETY.gateOpen = true; SAFETY.emptySince = 0;
          SAFETY.bossOnline = [...real].some((pn) => PM_NAMES.has(pn));
        } else {
          if (!SAFETY.emptySince) SAFETY.emptySince = Date.now();
          if (Date.now() - SAFETY.emptySince > 10000) SAFETY.gateOpen = false;
        }
      }
      for (const n of Object.keys(LIVE_BOTS)) {
        if (!botAllowedOnline(n)) {
          log(n, 'SAFETY disconnect:', safetyBlockReason(n));
          try { LIVE_BOTS[n].end(); } catch (e) { /* already closed */ }
        }
      }
    } catch (e) { log('SAFETY supervisor error:', e.message); }
  }, 5000);
  setInterval(() => {
    try {
      if (Object.keys(LIVE_BOTS).length || SAFETY.pingBusy || !mcPing || inQuietHours()) return;
      SAFETY.pingBusy = true;
      mcPing.ping({ host: SERVER_HOST, port: SERVER_PORT, version: VERSION }, (err, res) => {
        SAFETY.pingBusy = false;
        if (err || !res || !res.players) { if (SAFETY.gateOpen) log('SAFETY: server status ping failed - gate closed'); SAFETY.gateOpen = false; return; }
        const online = res.players.online || 0;
        if (online >= 1) {
          if (!SAFETY.gateOpen) log('SAFETY: real player detected via status ping (', online, 'online ) - gate open, bots joining');
          SAFETY.gateOpen = true;
          const sample = (res.players.sample || []).map((x) => x && x.name).filter(Boolean);
          SAFETY.bossOnline = sample.length ? sample.some((pn) => PM_NAMES.has(pn)) : true;
        } else if (SAFETY.gateOpen) { SAFETY.gateOpen = false; log('SAFETY: server online but empty - gate closed'); }
      });
    } catch (e) { SAFETY.pingBusy = false; }
  }, 25000);
  log('SAFETY gate active: KEEPER mode (server never sleeps) + presence boost + sentinel + shift rotation with overlap + lag guard');
} else {
  log('SAFETY gate DISABLED by SAFETY_GATE=0 (controlled test session only)');
}

// ---------------- Launch ----------------
log('Starting keeper bots at', `${HOST}:${PORT}`, 'version', VERSION, DIRECT ? '(direct)' : '(via ViaProxy)', 'bots:', BOT_NAMES.join(','));
const BEHAVIORS = {
  Nabil: () => guideBehavior,
  Rasel: () => policeBehavior('Rasel', true),
  Karim: () => policeBehavior('Karim', false),
  Imran: () => citizenBehavior('Imran', 1),
  Sabbir: () => citizenBehavior('Sabbir', 2),
  Rahim: () => citizenBehavior('Rahim', 0),
};
const keepers = [];
BOT_NAMES.forEach((name, i) => {
  const behavior = LIGHT ? aliveBehavior(name) : BEHAVIORS[name]();
  if (i === 0) keepers.push(createKeeper(name, behavior));
  else setTimeout(() => keepers.push(createKeeper(name, behavior)), i * 12000);
});

process.on('SIGTERM', () => { log('SIGTERM received, exiting'); process.exit(0); });
process.on('SIGINT', () => { log('SIGINT received, exiting'); process.exit(0); });
