import { install } from '../review-loop/install.mjs';
import { build } from './build.mjs';

console.log(await install(process.env.RAILS_URL || 'http://127.0.0.1:3001', process.argv[2], build()));
