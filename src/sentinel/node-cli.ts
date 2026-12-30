/** Developer fallback under Node.js. PDFs and images cannot be read here, so they are blocked. */
import { main } from './cli.js';

void main();
