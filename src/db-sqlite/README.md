# @alexi/db-sqlite

SQLite native FFI database backend and migration schema editor for Alexi ORM
(`@alexi/core/db`), powered by `@db/sqlite`.

## Usage

```ts
import { setup } from "@alexi/core";
import { SQLiteBackend } from "@alexi/db-sqlite";

await setup({
  DATABASES: {
    default: new SQLiteBackend({ path: "./data/app.db" }),
  },
});
```
