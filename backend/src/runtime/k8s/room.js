// Creating a pod when the quota may be used up: Loop can stop something idle
// and try again (../../make-room.js, set by the server).
import { kubectl } from './kubectl.js';

let makeRoom = async () => false;
export function setMakeRoom(fn) { makeRoom = fn; }
export const askForRoom = request => makeRoom(request);

const TRIES = 3;

// `check()` may throw to give up (the start was cancelled meanwhile).
export async function createWithRoom(pod, { projectId = null, say, check = () => {} } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await kubectl(['create', '-f', '-'], { input: JSON.stringify(pod) });
    } catch (err) {
      if (!err.quota || i === TRIES || !await makeRoom({ resources: err.resources, projectId, say })) throw err;
      check();
    }
  }
}
