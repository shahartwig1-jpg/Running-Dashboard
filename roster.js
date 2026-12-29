// The list of runners to sync (and to push workouts to): the private roster (ATHLETES_JSON secret or config.json,
// which also holds any runner's own API key) plus every runner in the app's `runners` table that isn't in it.
// So a new runner only needs a `runners` row (and a `runner_emails` row to sign up); the secret need not change.
// Private roster entries keep their place and come first, so "#N" numbers never shift; runners added from the
// table follow, oldest Intervals id first. A row whose id isn't an Intervals athlete id ("i" + digits) is ignored.
const INTERVALS_ID = /^i\d+$/;

function mergeRoster(privateList, dbRunners) {
  const list = (privateList || []).slice();
  const known = new Set(list.map(a => String(a.id)));
  const extra = (dbRunners || [])
    .filter(r => r && INTERVALS_ID.test(String(r.id)) && !known.has(String(r.id)))
    .sort((a, b) => Number(String(a.id).slice(1)) - Number(String(b.id).slice(1)))
    .map(r => ({ id: String(r.id), name: r.name || String(r.id) }));
  return list.concat(extra);
}

// Reads the table; on any failure returns the private list unchanged (the sync must not stop for this).
async function withAppRunners(privateList, getRunners) {
  try {
    return mergeRoster(privateList, await getRunners());
  } catch (e) {
    console.log(`Runner list: could not read the app's runners table (${e.message}); using the private roster only.`);
    return (privateList || []).slice();
  }
}

module.exports = { mergeRoster, withAppRunners };
