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
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const PROXY_HOST = process.env.VIAPROXY_HOST || '127.0.0.1';
const PROXY_PORT = parseInt(process.env.VIAPROXY_PORT || '25568', 10);
const VERSION = '1.21.11';
const BOT_NAMES = ['Nabil', 'Rasel', 'Imran', 'Sabbir', 'Rahim', 'Karim'];
const PM_NAMES = new Set(['DON_GAMER', 'ADMIN_NILOY']);
const BOT_SET = new Set(BOT_NAMES);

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

// Generic bot wrapper: connection, chat queue (450ms), AuthMe handling,
// reconnect with backoff. Behavior is attached by the role functions.
function createKeeper(name, onSpawn) {
  let backoff = 15000;
  let reconnectTimer = null;
  let stopped = false;

  function start() {
    if (stopped) return;
    const bot = mineflayer.createBot({
      host: PROXY_HOST, port: PROXY_PORT, username: name,
      auth: 'offline', version: VERSION,
    });
    bot.loadPlugin(pathfinder);

    // --- chat queue, drained every 450ms ---
    const queue = [];
    const drainer = setInterval(() => {
      if (queue.length && bot.entity) {
        const m = queue.shift();
        try { bot.chat(m); } catch (e) { /* socket closing */ }
      }
    }, 450);
    const say = (m) => queue.push(m);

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

    bot.once('spawn', () => {
      backoff = 15000; // reset on success
      log(name, 'SPAWN OK at', bot.entity.position.toString());
      onSpawn(bot, say).catch((e) => log(name, 'behavior error:', e.message));
    });
    bot.on('kicked', (r) => log(name, 'kicked:', String(r).slice(0, 300)));
    bot.on('error', (e) => log(name, 'error:', e.message));
    bot.on('end', (reason) => {
      clearInterval(drainer);
      if (stopped) return;
      log(name, 'disconnected (', String(reason), '), reconnecting in', Math.round(backoff / 1000), 's');
      reconnectTimer = setTimeout(start, backoff);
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

// ---------------- Launch ----------------
log('Starting Minehut keeper bots via ViaProxy at', `${PROXY_HOST}:${PROXY_PORT}`);
const keepers = [];
keepers.push(createKeeper('Nabil', guideBehavior));
setTimeout(() => keepers.push(createKeeper('Rasel', policeBehavior('Rasel', true))), 4000);
setTimeout(() => keepers.push(createKeeper('Imran', policeBehavior('Imran', false))), 8000);
setTimeout(() => keepers.push(createKeeper('Sabbir', policeBehavior('Sabbir', false))), 12000);
setTimeout(() => keepers.push(createKeeper('Rahim', citizenBehavior('Rahim', 0))), 16000);
setTimeout(() => keepers.push(createKeeper('Karim', citizenBehavior('Karim', 5))), 20000);

process.on('SIGTERM', () => { log('SIGTERM received, exiting'); process.exit(0); });
process.on('SIGINT', () => { log('SIGINT received, exiting'); process.exit(0); });
