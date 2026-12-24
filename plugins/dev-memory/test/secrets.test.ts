import { expect, test } from "bun:test";
import { redactSecrets } from "../src/core/secrets";

test("each kind of secret is masked with its name", () => {
  const text = [
    "key AKIAIOSFODNN7EXAMPLE here",
    "gh ghp_abcdefghijklmnopqrstuvwxyz123456",
    'password = "hunter2hunter2"',
    "db postgres://app:s3cret@db.internal:5432/billing",
  ].join("\n");

  const masked = redactSecrets(text);

  expect(masked).toContain("[REDACTED:AWS access key id]");
  expect(masked).toContain("[REDACTED:GitHub token]");
  expect(masked).toContain("[REDACTED:hard-coded credential]");
  expect(masked).toContain("[REDACTED:credentials inside a URL]db.internal:5432/billing");
  for (const secret of ["AKIAIOSFODNN7EXAMPLE", "ghp_abcdefghijklmnopqrstuvwxyz123456", "hunter2hunter2", "s3cret"]) {
    expect(masked).not.toContain(secret);
  }
});

test("a private key is masked as a whole block, not just its header", () => {
  const text = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----\nafter";
  expect(redactSecrets(text)).toBe("before\n[REDACTED:private key]\nafter");
});

test("a key pasted without its end line is masked to the end of the text", () => {
  expect(redactSecrets("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA")).toBe("[REDACTED:private key]");
});

test("every occurrence is masked, and masking twice changes nothing more", () => {
  const once = redactSecrets("ghp_aaaaaaaaaaaaaaaaaaaa and ghp_bbbbbbbbbbbbbbbbbbbb");
  expect(once).toBe("[REDACTED:GitHub token] and [REDACTED:GitHub token]");
  expect(redactSecrets(once)).toBe(once);
});

test("a password in a URL is masked to its end, an @ or a colon in it included", () => {
  for (const url of ["mysql://root:P@ssw0rd@db/app", "amqp://u:a:b@c@db/app", "postgres://app:s3cret@db/app", `mysql://app:s3'c"r<e>t@db/app`, "mysql://app:春天s3cret@db/app"]) {
    expect(redactSecrets(url)).toBe("[REDACTED:credentials inside a URL]db/app");
  }
  for (const text of ["http://localhost:8080，有問題找a@example.com", '{"url":"http://localhost:8080","mail":"a@example.com"}', "https://example.com:8443/@acme/billing"]) {
    expect(redactSecrets(text)).toBe(text);
  }
});

test("ordinary conversation is left alone", () => {
  const text = "invoiceStatus 維持 PAYMENT_OVERDUE_SECOND_NOTICE；token 放在 header，不寫進 config";
  expect(redactSecrets(text)).toBe(text);
});

test("the keys and passwords people paste most are masked", () => {
  // Assembled here, so nothing in this file looks like a real key to a scanner.
  const pasted = [
    `sk-${"ant-api03-"}${"a1".repeat(20)}`,
    `sk_${"live"}_${"a1".repeat(12)}`,
    `AIza${"a1".repeat(17)}a`,
    `glpat-${"a1".repeat(10)}`,
    `npm_${"a1".repeat(18)}`,
    `glrt-${"a1".repeat(10)}`,
    `xapp-1-${"A1".repeat(6)}-${"12".repeat(6)}-${"a1".repeat(20)}`,
    `https://hooks.slack.com/${"services"}/T${"A1".repeat(4)}/B${"A1".repeat(4)}/${"a1".repeat(12)}`,
    `GOCSPX-${"a1".repeat(14)}`,
    `ya29.${"a1".repeat(20)}`,
    `Authorization: Bearer ${"a1".repeat(12)}`,
    `Authorization: Basic ${"YTFi"}MmMzOmQ0ZTVmNg==`,
    `ASIA${"A1B2".repeat(4)}`,
    `eyJ${"a1".repeat(10)}.eyJ${"b2".repeat(10)}.${"c3".repeat(10)}`,
    `session-eyJ${"a1".repeat(10)}.eyJ${"b2".repeat(10)}.${"c3".repeat(10)}`,
    `eyJ${"a1".repeat(4000)}.eyJ${"b2".repeat(10)}.${"c3".repeat(10)}`, // with a certificate chain in its header
    `DB_PASSWORD=${"hunter"}hunter`,
    `  password: ${"s3cret"}value`,
    `{"password": "${"correct"}horse"}`,
    `AWS_SESSION_TOKEN=${"IQoJ"}b3JpZ2luX2Vj`,
    `redis://:${"s3cret"}pw@host:6379`,
    `SECRET_KEY = "${"django"}insecurekey"`,
    `api_key_prod: '${"abcd"}efghijk'`,
    `whsec_${"a1".repeat(16)}`,
    `xoxe-1-${"a1".repeat(12)}`,
    `hf_${"aB".repeat(17)}`,
    `glsa_${"a1".repeat(16)}_${"0a1b2c3d"}`,
    `SG.${"a1".repeat(11)}.${"b2".repeat(21)}b`,
    `glrtr-${"a1".repeat(10)}`,
    `gloas-${"a1".repeat(10)}`,
  ];
  for (const text of pasted) expect(redactSecrets(text)).toContain("[REDACTED:");
  expect(redactSecrets(`glrt-${"a1".repeat(10)}.01.0w1a2b3c4 next`)).toBe("[REDACTED:GitLab token] next"); // with its version and checksum
});

test("a password with punctuation in it goes as a whole", () => {
  for (const value of ["pa$$w0rd,then;more(1)", "$tr0ng-passw0rd", "ab1,defghijkl"]) {
    expect(redactSecrets(`DB_PASSWORD=${value} next`)).toBe("DB_[REDACTED:hard-coded credential] next");
    expect(redactSecrets(`password: ${value} next`)).toBe("[REDACTED:hard-coded credential] next");
  }
});

test("a password with a bracket in it is not taken for a function call", () => {
  for (const value of ["Summer2024(prod)", "hunter2024[x9", "hunter[x9abc", "correct(horse)1", "Tr0ub4dor(3)"]) {
    expect(redactSecrets(`password: ${value}`)).toBe("[REDACTED:hard-coded credential]");
    expect(redactSecrets(`password: ${value} next`)).toBe("[REDACTED:hard-coded credential] next");
  }
});

test("a password written as the default of a placeholder is masked", () => {
  for (const text of [
    'password: "${DB_PASSWORD:hunter2hunter2}"',
    "password: ${DB_PASSWORD:hunter2hunter2}",
    "DB_PASSWORD=${OTHER:-hunterhunter}",
    "DB_PASSWORD=${OTHER-hunterhunter}",
    'password: "${OTHER-hunter2hunter2}"',
    "password: ${other-hunter2hunter2}",
    "DB_PASSWORD=${OTHER},hunterhunter",
    'password: "${OTHER};hunter2hunter2"',
    "password: <user>)hunter2",
    'secret = "{{hunter2}}hunter2"',
    `password: "{{db_password|default('hunter2hunter2')}}"`,
    `password = "it'shunter2hunter2"`,
    "password: <hunter2hunter2",
    "password: $(hunter2hunter2",
    "password: ${DB_PASSWORD:hunterhunterhunter}",
    "密碼：hunter2x",
    "測試機帳號 demo，密碼是 hunter2x，先用這組",
    "密碼=hunter2x",
    "測試機密碼是：hunter2x",
    "密碼：/hunter2x",
    "密碼是 md5hunter2",
    "密碼：1990-01-01",
    "密碼：SHA256!x9",
    "密碼是「hunter2x」",
    "密碼：『hunter2x』，先用這組",
    "密碼改成“hunter2x”",
    "**密碼**：hunter2x",
    "**password:** hunter2hunter2",
    "密碼改成 hunter2x，記得更新",
    "password：hunter2hunter2",
    "API key: hunter20f3b9c1d2e4a5b6c7",
    "API key 是 hunter20f3b9c1d2",
    "token 是 hunter2hunter2，先用這個",
    "token 是：hunter2hunter2",
    "token 是:hunter2hunter2，先用這個",
    "secret 為： 「hunter2hunter2」",
    `password := "hunter22"`,
    `'password' => 'hunter22'`,
    `:secret=>"hunter2hunter"`,
    "mysql -uroot -phunterhunter billing",
    "mysqldump -h db.internal -u root -p'hunter2' billing > dump",
    "docker exec -it db mysql -phunter2",
    "mysql -h db \\\n  -u root \\\n  -phunter2pass billing",
    "mysql -uroot -p'$hunter-passw0rd' billing",
    "mysql -uroot -p$hunter-passw0rd billing",
    `mariadb-dump -u root -p"two hunter 2" billing`,
    "mysql -u root -password: hunter2024",
    "mysql 連線參數 -user：root -password：hunter2024",
    "mysqldump billing -u root -phunter2 > billing.sql",
    "mysqldump my-billing orders items \\\n  -h db -phunter2",
    "mysqladmin ping -h localhost -uroot -phunter2",
    "mysql.exe billing -phunter2",
    "測試帳號 demo，password 是:hunter2，先用這組",
    "password是:hunter-password-24",
    "password 是:Hunter(2024)",
    "password: sha1(hunter12345)",
    "password=md5(hunter2024",
    "password: SHA256(hunter2hunter2)",
    "secret 是「hunter2hunter2」",
    "API 金鑰：hunter2hunter2",
    "密碼 hunter2024",
    "密碼 hunter-vacation24",
    "密碼 base64hunter99!",
    "token 是 oauth2hunter2hunter",
    "secret 是 base64:aHVudGVyMmh1bnRlcjI=",
    "密碼 OAuth2Hunter2024",
    "測試機密碼「hunter2024」",
    "pwd: hunter2x",
    "Server=db;Uid=sa;Pwd=hunter2x;",
    "MYSQL_PWD=hunter2x",
    "DB_PASS=hunterhunter",
    "db_pass: hunter2x",
    "passphrase: hunter2x",
    'password = "hunter2"',
    'password: "hunter two 2 hunter"',
    String.raw`curl -d "{\"password\":\"hunter2hunter\"}" https://example.com`,
    "mysqldump --password hunter2x billing",
    "tool --api-key=hunter2x run",
    "curl -s -u demo:hunterhunter https://example.com",
    `curl --user "demo:hunterhunter" https://example.com`,
    "<password>hunter2x</password>",
    "<db.password>hunterhunter</db.password>",
    "<password>${env.DB_PASSWORD:hunter2x}</password>",
    `<token>hunter2${"x1".repeat(300)}</token>`,
  ]) {
    const masked = redactSecrets(text);
    expect(masked).toContain("[REDACTED:hard-coded credential]");
    expect(masked).not.toContain("hunter");
  }
});

test("code and placeholders that only look like one are kept", () => {
  for (const text of [
    "token: string",
    "password: ${DB_PASSWORD}",
    'password: "${DB_PASSWORD}"',
    "DB_PASSWORD=<your password>",
    "DB_PASSWORD=${DB_PASSWORD:-}",
    "DB_PASSWORD=${DB_PASSWORD:?set it first}",
    "DB_PASSWORD=$(cat /run/secrets/db1)",
    'password: "{{db_password_1}}"',
    'password: "${spring.datasource.password1}"',
    'password: "${my-app.datasource-1.password}"',
    "connect(password=${DB_PASSWORD_1});",
    'token: "${{secrets.GH_TOKEN_1}}"',
    'password: "${env:DB_PASSWORD}"',
    "const token = readToken(file2);",
    "task-notification-handler-for-workers",
    "Bearer authentication-with-refresh",
    "max_tokens: 100000",
    "const token = tokens[10];",
    "const token = store.readToken(file2, now);",
    'tokenizer: "unicode61"',
    "密碼：長度至少8碼，要有英文跟數字",
    "密碼用 SHA256 加鹽，密碼 SHA256 之後才存",
    "密碼：${DB_PASSWORD_1}",
    "密碼是「${DB_PASSWORD_1}」",
    "密碼改成「SHA256」加鹽",
    "忘記密碼 /api/v1/auth/reset，改密碼 2026-10-01 上線，重設密碼 PasswordResetV2Service",
    "重設密碼：/api/v1/auth/reset",
    "重設密碼：https://example.com/reset/v1",
    "密碼改成 SHA256 加鹽，密碼是 bcrypt10 雜湊後才存，密碼為 SHA-256 雜湊",
    "密碼改成 2026-10-01 到期",
    "密碼欄位 varchar(255)",
    "密碼 varchar(255)，不能是空的",
    "密碼 SHA256 之後才存，密碼 ${DB_PASSWORD_1}",
    "密碼:${DB_PASSWORD_1}",
    "token 是 JWT，15 分鐘過期",
    "token 是 OAuth2.0 標準的，token 是 base64url 編碼，token 是 HS256/RS256 簽的",
    "token 是 access_token_v2 欄位，secret 是 billing-db-secret-1",
    "密碼 user_pwd_hash2 欄位",
    "上次換 token 是 12:30:45 的事",
    "token 是 readToken(file2) 拿到的",
    "secret 是 ${{secrets.GH_TOKEN_1}}",
    "pwd: /Users/demo/project-2",
    "OLDPWD=/Users/demo/project-2 PWD=~/project-22",
    "<password>${env.DB_PASSWORD_1}</password>",
    "Authorization: Basic authentication",
    'password: "string"',
    'token: "jwt"',
    'label = "password: " + name',
    "docker login --password-stdin, or --password string",
    "tool --token <your token> --password ${DB_PASSWORD_1}",
    "BYPASS=integration, COMPASS=northwest",
    "curl -u demo https://example.com:8443/v1",
    "12 pass: 10 tests",
    "密碼：AES-256-GCM 加密，密碼改成 Argon2id，密碼是 HMAC-SHA256 雜湊後才存",
    "token：HMAC-SHA256 簽章",
    "password: PBKDF2-HMAC-SHA256",
    "token 是：HMAC-SHA256 簽的，token 是:RS256/ES256 都可以",
    "token := sha256Hex(b64)",
    "tokens.map((x) => x.token => base64url(x))",
    "mysql -u root -p billing",
    "mysql -uroot -p$MYSQL_ROOT_PASSWORD, or -p${MYSQL_ROOT_PASSWORD}",
    "docker run --name mysql -p3306:3306 -d mysql:8",
    "docker run --name mysql -p127.0.0.1:3306:3306 mysql:8",
    "用 `docker run --name mysql -p3306:3306`，或 (docker run --name mysql -p${MYSQL_PORT}:3306)",
    '`mysql -uroot -p$MYSQL_ROOT_PASSWORD`, or mysql -uroot -p"${MYSQL_PWD}" billing',
    "專案用 mysql 跟 mybatis，@Param 拿不到名字是因為 javac 沒加 -parameters",
    "mysql mapper 編譯時加 -parameters，再用 ssh -p2222 連",
    "**`mysql -p…`** 跟 **`mysql -p...`** 都要數字",
    "brew install mysql then ssh -p2222 host, or mysql mapper needs -parameters",
    "gcc -I/usr/include/mysql -lmysqlclient -pthread",
    "docker run --name mysql -p3306-3310:3306-3310 mysql:8",
    "SG.AbstractSecurityGroupRule.createSecurityGroupRule",
    "mysql --port 3306 --protocol=tcp",
  ]) {
    expect(redactSecrets(text)).toBe(text);
  }
});

test("of a mysql command only the password goes, and all of it", () => {
  for (const password of [`"hun\\"ter2"`, `'hun'\\''ter2'`]) expect(redactSecrets(`mysql -uroot -p${password} billing`)).toBe("mysql -uroot [REDACTED:hard-coded credential] billing");
  expect(redactSecrets("docker exec -i db mysql -uroot -phunter2 billing < a.sql")).toBe("docker exec -i db mysql -uroot [REDACTED:hard-coded credential] billing < a.sql");
});

test("a value of a size no algorithm has is a password", () => {
  for (const value of ["bcrypt2024", "aes-2024", "md5-2024"]) expect(redactSecrets(`password: ${value}`)).toBe("[REDACTED:hard-coded credential]");
});

test("a pasted dump is masked in no time", () => {
  const start = Date.now();
  redactSecrets("deadbeef0123".repeat(25_000));
  redactSecrets("PASSWORD_".repeat(25_000));
  redactSecrets("token=a(".repeat(25_000));
  redactSecrets("-eyJabcdefghijk".repeat(8_000));
  for (const part of ["mysql -u ", "mysql -p ", "mysql -u \\\n"]) redactSecrets(part.repeat(25_000));
  for (const word of ["密碼", "token", "api ", "token 是", "token :", "mysql"]) redactSecrets(`${word}${" ".repeat(100_000)}`);
  redactSecrets("<password>".repeat(20_000));
  redactSecrets("密碼 ".repeat(40_000));
  expect(Date.now() - start).toBeLessThan(5000); // on a busy machine; what is quadratic takes far longer
});

test("an AWS secret key is masked under every name AWS gives it", () => {
  const key = `wJalrXUtnFEMI${"/K7MDENG/"}bPxRfiCYzzEXAMPLE1`;
  for (const text of [`"SecretAccessKey": "${key}"`, `secretAccessKey: "${key}"`, `secretKey: "${key}"`, `Secret key: ${key}`, `Secret access key: ${key}`, `<secretKey>${key}</secretKey>`]) {
    expect(redactSecrets(text)).not.toContain(key);
  }
  for (const text of ["the secret key is rotated monthly", "secretKey: string", "secret key：放在 vault", "SecretAccessKey: ${AWS_SECRET}"]) expect(redactSecrets(text)).toBe(text);
});

test("every kind of private key block is masked whole", () => {
  for (const kind of ["DSA PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK", "PRIVATE KEY"]) {
    expect(redactSecrets(`前\n-----BEGIN ${kind}-----\nMIIEowIBAAKC\n-----END ${kind}-----\n後`)).toBe("前\n[REDACTED:private key]\n後");
  }
  const open = "-----BEGIN PUBLIC KEY-----\nMIIEowIBAAKC\n-----END PUBLIC KEY-----";
  expect(redactSecrets(open)).toBe(open);
});

test("a key header that is only mentioned does not take the rest of the message with it", () => {
  const header = "-----BEGIN PRIVATE KEY-----";
  expect(redactSecrets(`檔案要用 ${header} 開頭，然後\n改 config.toml 再重開`)).toBe("檔案要用 [REDACTED:private key] 開頭，然後\n改 config.toml 再重開");
  const line = "MIIEowIBAAKC".repeat(5);
  for (const [between, prefix] of [["\n", ""], ["\\n", ""], ["\r\n", "    "], ["\n", "> "], ["\n", " ".repeat(20)], ["\n", "    12\t"], ["\n", "  7→"]]) {
    expect(redactSecrets([header, line, line, "MIIEow"].join(`${between}${prefix}`))).toBe("[REDACTED:private key]");
  }
  expect(redactSecrets(`{"key": "${header}\\r\\n${line}\\r\\n${line}"}`)).toBe('{"key": "[REDACTED:private key]');
  expect(redactSecrets(`"${header}\\n${line}", "next"`)).toBe('"[REDACTED:private key]');
  expect(redactSecrets(`-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\n\n${line}`)).toBe("[REDACTED:private key]");
});

test("the Chinese words around a value are kept, and a value among them is still masked", () => {
  for (const text of [
    "決定 token：不存資料庫，只存雜湊，查詢時比對前8碼",
    "password：至少12個字元，要有大小寫",
    "跑的時候加 --password 參數，長度至少8碼以上",
    "curl -u 帳號:密碼就好，不用另外登入",
  ]) {
    expect(redactSecrets(text)).toBe(text);
  }
  expect(redactSecrets("token：abcd1234efgh，下週換掉")).toBe("[REDACTED:hard-coded credential]，下週換掉");
  expect(redactSecrets("password: Pässwörd-2024")).toBe("[REDACTED:hard-coded credential]");
});
