/**
 * Tests for request body parsers (`JSONParser`, `FormParser`, `MultiPartParser`)
 * and `parserClasses` integration with `APIView` and `ModelViewSet`.
 *
 * @module @alexi/restframework/parsers/parsers_test
 */

import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
} from "jsr:@std/assert@1";
import { ParseError, UnsupportedMediaType } from "../exceptions.ts";
import { APIView, type APIViewContext } from "../views/api_view.ts";
import {
  BaseParser,
  FormParser,
  JSONParser,
  MultiPartParser,
  parseRequestWithParsers,
  selectParser,
} from "./parsers.ts";
import { parseRequestData } from "../viewsets/model_viewset.ts";

// ============================================================================
// Unit Tests: JSONParser, FormParser, MultiPartParser
// ============================================================================

Deno.test("JSONParser: parses application/json and vendor +json bodies", async () => {
  const parser = new JSONParser();
  assertEquals(parser.matches("application/json"), true);
  assertEquals(parser.matches("application/json; charset=utf-8"), true);
  assertEquals(parser.matches("application/vnd.api+json"), true);
  assertEquals(parser.matches("application/x-www-form-urlencoded"), false);

  const req = new Request("http://localhost/api/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Hello", count: 3 }),
  });
  assertEquals(await parser.parse(req), { title: "Hello", count: 3 });

  // Empty body returns {}
  const emptyReq = new Request("http://localhost/api/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "",
  });
  assertEquals(await parser.parse(emptyReq), {});
});

Deno.test("JSONParser: throws ParseError on malformed JSON", async () => {
  const parser = new JSONParser();
  const req = new Request("http://localhost/api/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{ invalid json",
  });

  await assertRejects(
    async () => await parser.parse(req),
    ParseError,
  );
});

Deno.test("FormParser: parses application/x-www-form-urlencoded bodies", async () => {
  const parser = new FormParser();
  assertEquals(parser.matches("application/x-www-form-urlencoded"), true);
  assertEquals(
    parser.matches("application/x-www-form-urlencoded; charset=UTF-8"),
    true,
  );
  assertEquals(parser.matches("application/json"), false);

  const req = new Request("http://localhost/api/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "title=Hello+World&tag=news&tag=tech",
  });

  const data = await parser.parse(req);
  assertEquals(data.title, "Hello World");
  assertEquals(data.tag, ["news", "tech"]);
});

Deno.test("MultiPartParser: parses multipart/form-data keeping File instances", async () => {
  const parser = new MultiPartParser();
  assertEquals(parser.matches("multipart/form-data; boundary=---abc"), true);

  const formData = new FormData();
  formData.append("name", "Report");
  formData.append(
    "file",
    new File(["hello"], "report.txt", { type: "text/plain" }),
  );

  const req = new Request("http://localhost/api/", {
    method: "POST",
    body: formData,
  });

  const data = await parser.parse(req);
  assertEquals(data.name, "Report");
  assertInstanceOf(data.file, File);
  assertEquals((data.file as File).name, "report.txt");
});

Deno.test("parseRequestData: supports application/x-www-form-urlencoded out of the box", async () => {
  const req = new Request("http://localhost/api/items/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "name=Widget&price=42",
  });

  const data = await parseRequestData(req);
  assertEquals(data, { name: "Widget", price: "42" });
});

Deno.test("selectParser & parseRequestWithParsers: throws UnsupportedMediaType for unknown media type", async () => {
  const req = new Request("http://localhost/api/", {
    method: "POST",
    headers: { "Content-Type": "application/xml" },
    body: "<root/>",
  });

  const selected = selectParser(req, [new JSONParser(), new FormParser()]);
  assertEquals(selected, null);

  await assertRejects(
    async () =>
      await parseRequestWithParsers(req, [new JSONParser(), new FormParser()]),
    UnsupportedMediaType,
  );
});

// ============================================================================
// APIView parserClasses Integration
// ============================================================================

Deno.test("APIView.parserClasses: restricts accepted Content-Types and returns 415/400", async () => {
  class JsonOnlyView extends APIView {
    override parserClasses = [JSONParser];

    override async post(context: APIViewContext): Promise<Response> {
      const data = await this.parseRequest(context.request);
      return Response.json({ received: data }, { status: 201 });
    }
  }

  const view = JsonOnlyView.asView();

  // Valid JSON succeeds
  const okRes = await view(
    new Request("http://localhost/api/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    }),
    {},
  );
  assertEquals(okRes.status, 201);
  assertEquals(await okRes.json(), { received: { hello: "world" } });

  // Form-encoded rejected with 415 Unsupported Media Type
  const formRes = await view(
    new Request("http://localhost/api/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "hello=world",
    }),
    {},
  );
  assertEquals(formRes.status, 415);

  // Malformed JSON rejected with 400 Bad Request
  const badJsonRes = await view(
    new Request("http://localhost/api/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    }),
    {},
  );
  assertEquals(badJsonRes.status, 400);
});

Deno.test("APIView.parserClasses: supports custom BaseParser subclass", async () => {
  class PlainTextParser extends BaseParser {
    readonly mediaType = "text/plain";

    override async parse(request: Request): Promise<Record<string, unknown>> {
      return { text: await request.text() };
    }
  }

  class EchoTextView extends APIView {
    override parserClasses = [PlainTextParser];

    override async post(context: APIViewContext): Promise<Response> {
      const data = await this.parseRequest(context.request);
      return Response.json(data);
    }
  }

  const view = EchoTextView.asView();
  const res = await view(
    new Request("http://localhost/echo/", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "raw text body",
    }),
    {},
  );
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { text: "raw text body" });
});
