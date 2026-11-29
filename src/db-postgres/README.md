# @alexi/db-postgres

PostgreSQL database backend and migration schema editor for Alexi ORM
(`@alexi/core/db`), powered by `npm:pg`.

## Usage

```ts
import { setup } from "@alexi/core";
import { PostgresBackend } from "@alexi/db-postgres";

await setup({
  DATABASES: {
    default: new PostgresBackend({
      url: Deno.env.get("DATABASE_URL"),
    }),
  },
});
```
