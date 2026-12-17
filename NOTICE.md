# Third-Party Notices & Attributions

Project: **حجز - Hagz (ai-front-desk)**  
Copyright (c) 2026 Hagz / Ahmed Hassan. All rights reserved.

This document lists the open-source software packages and vendor libraries used within this repository, along with their respective license types and copyright notices.

---

## 1. Embedded Vendor Libraries

### `qrcode.min.js`
- **Location:** `services/gateway/src/qrcode.min.js`
- **Lines of Code:** 2,297 lines
- **Author:** Kazuhiko Arase
- **Original Year:** 2009
- **Project URL:** http://www.d-project.com/
- **License:** MIT License (http://www.opensource.org/licenses/mit-license.php)
- **Trademark:** The word "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.
- **Copyright Header Status:** Verified present and intact in lines 1–16 of the source file.

---

## 2. Production Runtime Dependencies

All third-party runtime dependencies used in this project are licensed under permissive open-source licenses (MIT, Apache 2.0, BSD 2-Clause, ISC) that fully permit commercial software sale, proprietary distribution, and private ownership transfer without copyleft restrictions.

| Package | Version | License | Copyright / Maintainer | Role & Usage |
| :--- | :--- | :--- | :--- | :--- |
| **`whatsapp-web.js`** | `^1.26.0` | Apache-2.0 | Pedro Lopez & contributors | Headless WhatsApp Web client protocol emulation |
| **`puppeteer`** | `^23.0.0` | Apache-2.0 | Google Inc. | Headless Chrome browser automation runtime |
| **`better-sqlite3`** | `^11.0.0` | MIT | Joshua Wise & contributors | Fast, synchronous SQLite3 binding with WAL mode |
| **`express`** | `^4.19.2` | MIT | StrongLoop, Inc. & contributors | HTTP microservice routing and JSON API framework |
| **`zod`** | `^3.23.8` | MIT | Colin McDonnell & contributors | Runtime schema validation and data sanitization |
| **`pino`** | `^9.0.0` | MIT | Matteo Collina & contributors | Fast, structured JSON logger |
| **`dotenv`** | `^16.4.5` | BSD-2-Clause | Mot Dotla | Environment variable parser from `.env` |
| **`node-cron`** | `^3.0.3` | ISC | Lucas Merencia & contributors | Cron task scheduler for reminders and retention |

---

## 3. Development & Build Dependencies

| Package | Version | License | Maintainer |
| :--- | :--- | :--- | :--- |
| **`typescript`** | `^5.6.0` | Apache-2.0 | Microsoft Corporation |
| **`tsx`** | `^4.19.0` | MIT | Hiroki Osame (privatenumber) |
| **`supertest`** | `^7.2.2` | MIT | John Hollis & contributors |
| **`pino-pretty`** | `^11.0.0` | MIT | James Sumners |
| **`@types/*`** | Various | MIT | DefinitelyTyped community |

---

## 4. LLM provider Architecture & Upstream Relationship

- **Zero Source Coupling:** This project (`ai-front-desk`) does **NOT** import, copy, or link against internal source code, packages, or build artifacts of LLM provider.
- **Protocol:** LLM provider is invoked exclusively as an upstream OpenAI-compatible HTTP service (`/v1/chat/completions`) using Node.js native `fetch`.
- **Portability:** Any standard OpenAI-compatible API endpoint (Groq, OpenAI, Anthropic via proxy, vLLM, Ollama) can be used simply by updating `LLM_BASE_URL` and `LLM_API_KEY` in `.env`.

---

## 5. Commercial Compatibility Statement

There are **zero (0) GPL, AGPL, LGPL, or copyleft dependencies** in this codebase. All libraries utilize permissive licenses (MIT, Apache-2.0, BSD-2-Clause, ISC), ensuring total legal safety for private commercial sale, transfer of copyright, and proprietary deployment.
