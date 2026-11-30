import { defineConfig } from 'vitest/config';

// Mehrere Testdateien legen gleichzeitig eigene Datenbanken an und arbeiten darauf; unter dieser Last brauchen
// einzelne Schritte länger als die Standardgrenzen (5 s je Test, 10 s je Hook).
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
