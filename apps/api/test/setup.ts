import 'reflect-metadata';
import { loadRootEnv } from '@hub/db';

loadRootEnv();
process.env.LOG_LEVEL = 'silent';
