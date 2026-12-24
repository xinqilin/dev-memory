// Strings that must never be kept: masked before a turn is stored, and again before anything is sent to an AI.
//
// The plugin itself holds no credentials. These come from conversations: a connection string or a
// token pasted into a prompt would otherwise sit in memory.db long after the transcript is gone.

// A name such as password, SECRET_KEY or API key (`pwd` is also a shell's word for a directory: not before a path), and
// what stands in a document in place of the real value. The whole value has to be the placeholder:
// `${DB_PASSWORD:hunter2}` carries the password as its default.
const NAME = String.raw`(password|passwd|passphrase|[_-]pass(?![a-z])|pwd(?!["']?\s*[:=：]\s*["']?[/~.$])|secret(?:[ _-]?(?:access[ _-]?)?key)?|token|api[ _-]?key)([_-][a-z0-9_-]{0,30})?`;
const PLACEHOLDER_FORMS = [
  String.raw`\$\{(?:[A-Za-z_][\w.]{0,79}|[a-z][a-z0-9-]{0,40}(?:\.[a-z0-9-]{1,40}){1,8})(?::?\?[^}\n]{0,80}|:?-?)?\}`, // ${NAME}, ${my-app.db.password}
  String.raw`\$\{env:\w{1,80}\}`,
  String.raw`\$\{\{[^{}"'\n]{0,80}\}\}`, // ${{ secrets.NAME }}
  String.raw`\$\([^)\n]{0,200}\)`, // $(command)
  String.raw`<[^<>\n]{0,80}>`,
  String.raw`\{\{[^{}"'\n]{0,80}\}\}`,
];
const PLACEHOLDER = String.raw`(?!\[REDACTED:|(?:${PLACEHOLDER_FORMS.join("|")})[,;)]*(?:[\s"'」』”]|$))`;

// How a password is kept or a token signed: `AES-256-GCM`, `HMAC-SHA256`, `Argon2id`. Nothing but the whole name, in a size there is:
// `aes-2024` and `md5(hunter2)` can be, or have, the password.
const CIPHER = String.raw`(?:argon2(?:id|[id])|(?:pbkdf2-)?(?:hmac-?)?sha-?(?:[123]|224|256|384|512|3-(?:224|256|384|512))|aes-?(?:128|192|256)(?:-(?:gcm|cbc|ctr|ecb|ccm|xts|siv))?)[,;.)]*(?![!-~])`;

// What follows 密碼 in ordinary text: 「密碼改成 SHA256 加鹽」, 「密碼為 2026-10-01 到期」, 「重設密碼：/api/reset」.
const NO_PASSWORD = String.raw`${CIPHER}|(?:sha|md|aes|rsa|bcrypt|scrypt|argon|pbkdf)-?\d{1,4}(?:-\d{1,4})?(?:\(|[,;.)]*(?![!-~]))|\d{4}[-/]\d{1,2}[-/]\d{1,2}\s*[一-鿿]|/[a-z][\w-]*/|https?://`;

// The whole shape of a call or a column type: `readToken(file2)`, `varchar(255)`.
const CALL = String.raw`[A-Za-z_][\w.]{0,80}\([^\s"']{0,200}\)`;

// What follows 「token 是」 when it is about the token and not the token itself: `HS256`, `access_token_v2`, `billing-db-secret-1`.
// Words joined together are let through only when one of them says so: `summer-vacation24` is a password.
// No group repeated inside a group: that made the rule twenty times slower.
const ALGORITHM = "(?:oauth-?[12](?:\\.\\d)?|[hrep]s(?:256|384|512)|base(?:16|32|58|64)(?:url)?|uuid-?v?[1-8])";
const END = String.raw`(?=[,;.)"']*(?:[^!-~]|$))`;
const TERM = String.raw`(?:${ALGORITHM}(?:/${ALGORITHM})?|(?=[a-z_./-]{0,100}(?:token|secret|key|pwd|passwd|password|hash))[a-z]{1,40}[_./-][a-z_./-]{1,120}\d{0,2})${END}`;

// One character of a value without quotes. In Chinese the next words follow without a space, so they end it: `token：不存資料庫，比對前8碼`.
const VALUE = String.raw`[^\s"'\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]`;

// The `-p` of a MySQL command, where the password follows without a space, on that line or one it goes on to. `mysql then ssh -p2222` is a
// sentence: between the name and the options stands one word, or a few when the options say who connects to where (`mysqldump billing orders -u root`).
// Not a variable, a port of docker's, a flag of a compiler or `-p...`. What follows is looked at first: looking back is slow.
const VARIABLE = String.raw`\$(?:\w+|\{\w+\})`;
const NOT_TYPED = String.raw`(?!"?${VARIABLE}"?[,;)]*(?![!-_a-~])|(?:(?:[\d.]{7,15}:)?\d{1,5}(?:-\d{1,5})?|${VARIABLE}):\d{1,5}(?:-\d{1,5})?(?![\w-])|(?:thread|arameters)(?![!-~])|["']?\.{3})`;
const TYPED = String.raw`(?:'[^'\n]{1,80}'(?:\\''[^'\n]{0,80}'){0,9}|"(?:[^"\\\n]|\\[^\n]){1,80}"|["']?[!#-&(-~]{4,})`;
const GAP = String.raw`\s+(?:\\\r?\n\s*)?`;
const WORD = String.raw`(?!-)[^\s|;&\u0080-\uffff]{1,64}${GAP}`;
const OPTIONS = String.raw`(?:(?:${WORD})?-|(?:${WORD}){2,4}(?:-[uh]|--(?:user|host)\b))`;
const MYSQL = String.raw`(?<=(?=[a-z-]{5,20}(?:\.exe)?${GAP}${OPTIONS})\b(?:mysql|mariadb)[a-z-]{0,12}(?:\.exe)?(?=\s)(?:[^\n|;&\u3000-\u303f\uff00-\uffef]|\\\r?\n){0,300}\s-p)`;

export const SECRET_PATTERNS: [RegExp, string][] = [
  [/A[KS]IA[0-9A-Z]{16}/, "AWS access key id"],
  [/aws_secret_access_key\s*[:=]\s*\S+/i, "AWS secret access key"],
  [/gh[pousr]_[A-Za-z0-9]{16,}/, "GitHub token"],
  [/github_pat_[A-Za-z0-9_]{20,}/, "GitHub fine-grained token"],
  [/\bgl(?:pat|rtr?|dt|ptt|cbt|oas|soat|ft|imt|agent|ffct|wt)-[A-Za-z0-9_-]{20,}(?:\.[0-9a-z]{2}\.[0-9a-z]{9})?/, "GitLab token"],
  [/\bnpm_[A-Za-z0-9]{36}/, "npm token"],
  [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/, "private key"],
  [/xox[abeprs]-[A-Za-z0-9-]{10,}|\bxapp-\d-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{10,}/, "Slack webhook"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "AI API key"], // Anthropic and OpenAI
  [/\b[rs]k_(live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9+/]{20,}={0,2}/, "Stripe key"],
  [/\bhf_[A-Za-z0-9]{30,}/, "Hugging Face token"],
  [/\bglsa_[A-Za-z0-9]{20,}(?:_[A-Fa-f0-9]{8})?/, "Grafana token"],
  [/\bSG\.[A-Za-z0-9_-]{20,24}\.[A-Za-z0-9_-]{40,}/, "SendGrid key"],
  [/\bAIza[A-Za-z0-9_-]{35}/, "Google API key"],
  [/\b(?:GOCSPX-|ya29\.)[A-Za-z0-9_-]{20,}/, "Google credential"],
  [/\beyJ(?:(?!-eyJ)[A-Za-z0-9_-]){10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/, "JWT"],
  [/\b[Aa]uthorization["']?\s*[:=]\s*["']?[Bb]asic\s+(?=\S*[A-Z0-9=])[A-Za-z0-9+/]{8,}={0,2}/, "basic credentials"],
  [/\bBearer\s+(?=\S*\d)[A-Za-z0-9._~+/-]{16,}=*/i, "bearer token"],
  // Quoted: eight characters in one piece, or fewer or several words when there is a digit among them: `password: "string"` is a type.
  // The quotes can be escaped, in a JSON body on a command line. `:=` and `=>` count only here: without quotes, what follows them is code.
  [
    new RegExp(`${NAME}(?:\\\\?["'])?\\s*(?::=|=>|[:=：])\\s*\\\\?(?<quote>["'])${PLACEHOLDER}(?:(?:(?!\\\\?\\k<quote>)\\S){8,}|(?=[^"'\\n]{0,80}\\d)(?:(?!\\\\?\\k<quote>)[^\\n]){6,80})\\\\?\\k<quote>`, "i"),
    "hard-coded credential",
  ],
  [new RegExp(`--(?:password|passwd|pass|passphrase|token|secret|api-key)(?:=|\\s+)["']?${PLACEHOLDER}(?=${VALUE}{0,200}\\d)${VALUE}{6,}`, "i"), "hard-coded credential"],
  [new RegExp(`\\bcurl(?=\\s)[^\\n]{0,300}?\\s(?:-u|--user)[\\s=]\\s{0,3}["']?[^\\s:"']{1,80}:${PLACEHOLDER}${VALUE}{4,}`), "hard-coded credential"],
  // Without quotes, code looks the same (`token: string`, `token = next(a1)`), so the value has to hold a digit or be a placeholder's default, and
  // only the whole shape of a call or an index is let through: `Summer2024(prod)` and `hunter[x9` are passwords.
  [new RegExp(`${NAME}\\*{0,2}\\s*[:=：]\\*{0,2}\\s*${PLACEHOLDER}(?!${CIPHER})(?![A-Za-z_][A-Za-z_.]{0,80}[([][^\\s"']{0,200}[)\\],][;,]?(?:\\s|$))(?=\\$\\{[\\w.-]{1,80}:|${VALUE}{0,200}\\d)${VALUE}{8,}`, "i"), "hard-coded credential"],
  // Here only what is typed in ASCII can be the value.
  [new RegExp(`(?:密碼|密码|金鑰|密鑰|密钥)\\*{0,2}\\s*(?:(?:(?:是|為|为|設為|設成|改為|改成)\\s*)?[:=：]\\*{0,2}|是|為|为|(?:設為|設成|改為|改成)(?=\\s*[「『“]?[!-~]{8}))\\s*[「『“]?${PLACEHOLDER}(?!${NO_PASSWORD})(?=[!-~]{0,200}\\d)[!-~]{6,}`, "i"), "hard-coded credential"],
  // 「password 是:abc1234」: the colon says that a value follows, so one character less will do and only the name of an algorithm is let through.
  [new RegExp(`${NAME}\\s*(?:是|為|为)\\s*:(?=(?:["']|(?!["']))${PLACEHOLDER}(?!${CIPHER}|${ALGORITHM}(?:/${ALGORITHM})?${END}))(?=[!-~]{0,200}\\d)(?=[!-~]{0,200}[a-z])[!-~]{7,}`, "i"), "hard-coded credential"],
  // 「token 是 …」, and 「密碼 …」 with nothing in between, unless it is about changing one (the `..` is the word itself; a
  // lookbehind in front of it is slow): only what has a letter and a digit.
  [new RegExp(`${NAME}\\s*(?:是|為|为)(?:\\s*[:：])?\\s*[「『“"']?${PLACEHOLDER}(?!${NO_PASSWORD}|${CALL}|${TERM}|:)(?=[!-~]{0,200}\\d)(?=[!-~]{0,200}[a-z])[!-~]{8,}`, "i"), "hard-coded credential"],
  [new RegExp(`(?:密碼|密码)(?<!(?:重設|忘記|重置|更新|[改設])..)\\s*[「『“]?${PLACEHOLDER}(?!${NO_PASSWORD}|${CALL}|${TERM}|[:=])(?=[!-~]{0,200}\\d)(?=[!-~]{0,200}[a-z])[!-~]{8,}`, "i"), "hard-coded credential"],
  [new RegExp(`(?:password|passwd|secret(?:(?:access)?key)?|token|api[_-]?key)>(?!\\[REDACTED:|(?:${PLACEHOLDER_FORMS.join("|")})<)[^<\\s]{6,4000}(?=</)`, "i"), "hard-coded credential"],
  [new RegExp(`(PASSWORD|PASSWD|PASSPHRASE|_PASS|SECRET|TOKEN|API_KEY)(?![A-Z])[A-Z0-9_]{0,30}=${PLACEHOLDER}[^\\s"']{6,}`), "hard-coded credential"],
  // After the rules that go by a name: of `-password: hunter2` this one would take the name and leave the value.
  [new RegExp(`-p(?<=\\s-p)${NOT_TYPED}(?=(?:["']|(?!["']))${PLACEHOLDER})(?=${TYPED})${MYSQL}${TYPED}`), "hard-coded credential"],
  // To the last @ before anything that ends a URL in text, else to the first one. Not a port with more text behind it:
  // `http://localhost:8080，問 a@example.com`. The scheme is bounded: a pasted hex dump took a minute.
  [/[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/[^/\s:@]*:(?!\d{1,5}["'<>\u0080-\uffff])(?:[^/\s"'<>\u0080-\uffff]+|[^/\s:@]+)@/, "credentials inside a URL"],
];

// The pattern above finds a key by its header; masking only the header would keep the key itself.
const KEY_HEADER = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
/** Key material, whatever stands in front of it: an indent, a line number, a quote mark. Shorter than a whole line of it, only on its own. */
const KEY_LINE = /^[^A-Za-z+/=\u3000-\uffff]{0,40}(?:[A-Za-z0-9+/=]{16,}(?:\s|$)|[A-Za-z0-9+/=]{40})/;

function maskPrivateKeys(text: string): string {
  let masked = "";
  let at = 0;
  let hasEnd = true;
  for (const { index, 0: header } of text.matchAll(KEY_HEADER)) {
    if (index < at) continue;
    masked += `${text.slice(at, index)}[REDACTED:private key]`;
    at = index + header.length;
    KEY_END.lastIndex = at;
    hasEnd &&= KEY_END.test(text);
    if (hasEnd) at = KEY_END.lastIndex;
    // Cut off: all that follows goes. Unless none of the next lines is part of a key: then a sentence is only about the header.
    else if (text.slice(at, at + 1000).split(/\r?\n|\\n/, 5).some((line) => KEY_LINE.test(line))) return masked;
  }
  return masked + text.slice(at);
}

/** Replaces every match with [REDACTED:<kind>]. Errs on the side of masking too much. */
export function redactSecrets(text: string): string {
  let masked = maskPrivateKeys(text);
  for (const [pattern, what] of SECRET_PATTERNS) {
    masked = masked.replace(new RegExp(pattern.source, `${pattern.flags}g`), `[REDACTED:${what}]`);
  }
  return masked;
}

/** What redactSecrets would mask in it, by kind. */
export function secretsIn(text: string): string[] {
  return SECRET_PATTERNS.filter(([pattern]) => pattern.test(text)).map(([, what]) => what);
}

// {"password": "…"}: here only the key says what the value is.
const SECRET_KEY = new RegExp(`${NAME}$|^authorization$|密碼|密码|金鑰|密鑰|密钥`, "i");
const REAL_VALUE = new RegExp(`^${PLACEHOLDER}.`, "s");

function redactValue(key: string, value: string): string {
  return SECRET_KEY.test(key) && REAL_VALUE.test(value) ? "[REDACTED:hard-coded credential]" : redactSecrets(value);
}

/** The same for JSON text: each string in it on its own, so what comes out is still JSON. */
export function redactJson(json: string): string {
  return JSON.stringify(JSON.parse(json), (key, value) => (typeof value === "string" ? redactValue(key, value) : value));
}
