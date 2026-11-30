import { join } from 'node:path';
import { workspace as workspaceIn } from '@answerfield/compiler/testing';
import { LIBRARY as GEOMETRY } from '@answerfield/lib-geometry';
import { LIBRARY as MEDIA } from '@answerfield/lib-media';
import { LIBRARY as STD } from '@answerfield/stdlib';

/** Loads this package's own fixtures (`test/fixtures`) plus inline sources into one workspace, with std and the official libraries. */
export const workspace = (extra: Record<string, string> = {}) => workspaceIn(extra, join(__dirname, 'fixtures'), { libraries: [STD, GEOMETRY, MEDIA] });
