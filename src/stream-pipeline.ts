/**
 * stream/promises pipeline() for a list of stages built at run time
 * (throttling, hashing, quota checks). Node's typings only describe fixed
 * argument lists, so the call is typed here once.
 */
import { pipeline } from 'stream/promises';

type Stage = NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream;

export const pipelineStages = pipeline as unknown as (...stages: Stage[]) => Promise<void>;
