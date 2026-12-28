import { createServer, type AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { clamScan, fileProblem } from "@/server/file-safety";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const pdf = (...parts: (string | Buffer)[]) => Buffer.concat([Buffer.from("%PDF-1.5\n"), ...parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : p)), Buffer.from("\n%%EOF")]);
const stream = (dict: string, data: Buffer | string) => pdf(`1 0 obj\n<<${dict}>>\nstream\n`, data as string, "\nendstream\nendobj\n");

/** A zip with empty files of these names (enough for the file list to be read). */
function zip(...names: string[]): Buffer {
  const local = names.map((n) => {
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(n.length, 26);
    return Buffer.concat([h, Buffer.from(n)]);
  });
  let at = 0;
  const central = names.map((n, i) => {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(n.length, 28);
    h.writeUInt32LE(at, 42);
    at += local[i].length;
    return Buffer.concat([h, Buffer.from(n)]);
  });
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, ...central, end]);
}

describe("uploaded files", () => {
  it("must be what they say they are", async () => {
    expect(await fileProblem(Buffer.from("MZ program"), PDF)).toMatch(/don't match/);
    expect(await fileProblem(Buffer.from("MZ program"), "image/heic")).toMatch(/don't match/);
    expect(await fileProblem(Buffer.from([0x4d, 0x5a, 0, 0]), "text/plain")).toMatch(/don't match/);
    expect(await fileProblem(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg")).toBeNull();
    expect(await fileProblem(Buffer.from("નમસ્તે"), "text/plain")).toBeNull();
    expect(await fileProblem(Buffer.from("x"), "application/x-msdownload")).toMatch(/don't match/);
  });

  it("can't be a PDF that runs something", async () => {
    expect(await fileProblem(pdf("<</Type/Catalog>>"), PDF)).toBeNull();
    expect(await fileProblem(pdf("<</S/JavaScript/JS(x)>>"), PDF)).toMatch(/scripts/);
    expect(await fileProblem(pdf("<</S/J#61vaScript>>"), PDF), "written in codes").toMatch(/scripts/);
    expect(await fileProblem(pdf("<</S/Launch/F(cmd.exe)>>"), PDF)).toMatch(/scripts/);
    expect(await fileProblem(stream("/Type/ObjStm/Filter/FlateDecode", deflateSync(Buffer.from("<</S/JavaScript>>"))), PDF), "packed").toMatch(/scripts/);
    expect(await fileProblem(stream("/Type/ObjStm/Filter/FlateDecode", Buffer.from("broken")), PDF)).toMatch(/couldn't be checked/);
  });

  it("isn't refused for words or picture bytes that only look like one", async () => {
    expect(await fileProblem(stream("/Length 20", "(/JavaScript lesson) /JS "), PDF)).toBeNull();
    expect(await fileProblem(pdf("<</Title(JavaScript for beginners)/JSON 1>>"), PDF)).toBeNull();
  });

  it("can't be a Word file with macros", async () => {
    expect(await fileProblem(zip("[Content_Types].xml", "word/document.xml", "word/media/image1.png"), DOCX)).toBeNull();
    expect(await fileProblem(zip("word/document.xml", "word/vbaProject.bin"), DOCX)).toMatch(/macros/);
    expect(await fileProblem(zip("word/document.xml", "word/embeddings/oleObject1.bin"), DOCX)).toMatch(/macros/);
    expect(await fileProblem(zip("readme.txt"), DOCX)).toMatch(/don't match/);
  });

  it("finds the antivirus test file", async () => {
    const test = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");
    expect(await fileProblem(Buffer.from(test), "text/plain")).toMatch(/harmful/);
  });

  it("asks ClamAV, and never treats silence as clean", async () => {
    const answer = async (text: string) => {
      const got: Buffer[] = [];
      const s = createServer((c) => {
        c.on("data", (d) => {
          got.push(d);
          if (Buffer.concat(got).subarray(-4).equals(Buffer.alloc(4))) c.end(text);
        });
        c.on("error", () => {});
      });
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      const { port } = s.address() as AddressInfo;
      const r = await clamScan(Buffer.from("hello"), "127.0.0.1", port, 2000);
      s.close();
      expect(Buffer.concat(got).toString("latin1")).toBe("zINSTREAM\0\0\0\0\x05hello\0\0\0\0");
      return { r, port };
    };
    expect((await answer("stream: OK\0")).r).toBe("clean");
    expect((await answer("stream: Eicar FOUND\0")).r).toBe("virus");
    const { r, port } = await answer("");
    expect(r).toBe("no_answer");
    expect(await clamScan(Buffer.from("hello"), "127.0.0.1", port, 2000), "nobody there").toBe("no_answer");
  });
});
