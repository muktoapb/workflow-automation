// AI engines MuktoOS can run. Each turns its CLI's output into the same events:
// text, call, result, session (engine conversation id), done.
import * as claude from './claude.js';
import * as agy from './agy.js';
import * as codex from './codex.js';

export const ENGINES = { claude, agy, codex };
export const engineFor = (name) => ENGINES[name] || claude;
export const parserFor = (eng) => (eng.makeParser ? eng.makeParser() : eng.parse);
