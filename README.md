# Trexel PDF

**A web-based PDF editor with a dedicated Electron desktop application.**

Trexel PDF brings everyday PDF editing, document organization, and AI-assisted workflows into one workspace. The project is designed for people who need to review, modify, arrange, and manage PDF documents without constantly switching between separate tools.

The repository contains the browser-based application, a mobile-oriented web entry point, the Electron desktop application, and serverless API handlers for cloud and AI functionality.

## What you can do with Trexel PDF

- **View and edit PDFs** in an interactive document workspace.
- **Work with text** using formatting options such as bold, italic, underline, alignment, and lists.
- **Manage pages** by rearranging, merging, splitting, and extracting pages.
- **Insert images** and adjust their dimensions, rotation, and appearance.
- **Add signatures** to PDF documents.
- **Annotate documents** with available markup and redaction-related tools.
- **Use the AI assistant** to ask questions about document content and generate editing suggestions.
- **Connect AI providers** including Google Gemini, OpenAI, and Anthropic, with configurable provider and model settings.
- **Manage cloud documents** using account-based authentication and cloud storage.
- **Return to recent documents** and continue working from the editor.

Feature availability can differ between the web and desktop builds. Some cloud and AI capabilities require additional service configuration or credentials.

## Who is it for?

| Use case | Example workflow |
|---|---|
| Students | Prepare assignment PDFs, organize pages, and add content. |
| Office and business users | Make document adjustments, add signatures, and manage files. |
| Document-heavy workflows | Combine PDFs, extract pages, and rearrange documents. |
| Personal use | Edit and organize everyday PDF files. |
| AI-assisted document work | Ask questions about readable PDF content and request editing suggestions. |

## How it is built

Trexel PDF uses a web-first application architecture. The editor interface is built with HTML, CSS, and JavaScript. The same general editing experience is presented in a browser and embedded in the desktop application through Electron.

### Technology stack

| Component | Technology | Role |
|---|---|---|
| Interface | HTML5, CSS3, JavaScript | Application UI, styling, and interaction |
| PDF rendering | PDF.js | Rendering PDF pages in the editor |
| PDF manipulation | PDF-lib | Creating and modifying PDF documents |
| Desktop runtime | Electron | Running the editor as a desktop application |
| Desktop integration | Electron main process, preload, IPC | Controlled access to native desktop features |
| Packaging | Electron Builder | Building Windows installer and portable releases |
| Updates | Electron Updater | Desktop update workflow |
| Authentication | Firebase Authentication | User sign-in |
| Database | Firebase Realtime Database | Application and cloud document metadata |
| File storage | Firebase Cloud Storage | Cloud document and asset storage |
| Server-side Firebase | Firebase Admin SDK | Privileged backend operations |
| API layer | Node.js serverless handlers | Cloud document and AI service endpoints |
| AI | Gemini API and configurable provider integrations | AI chat and document-editing assistance |

The editor currently loads PDF.js, PDF-lib, and Firebase Web SDK resources from their respective CDN endpoints. A network connection is therefore required for those externally hosted resources.

## Architecture

```text
                         TREXEL PDF
                              |
                 +------------+------------+
                 |                         |
             Web App                 Desktop App
                 |                         |
          Browser runtime               Electron
                 |                         |
                 +------------+------------+
                              |
                         Editor UI
                              |
                    +---------+---------+
                    |                   |
                PDF.js               PDF-lib
              PDF rendering       PDF manipulation
                    |                   |
                    +---------+---------+
                              |
                       Cloud / API layer
                              |
             +----------------+----------------+
             |                |                |
         Firebase          API handlers      AI APIs
      Auth / Database     Cloud documents    Gemini
         / Storage         / snapshots      OpenAI
                                             Anthropic
```

### Web application

The web application runs in a modern browser and uses browser-based PDF technologies for rendering and document manipulation. The repository includes separate web entry points for the main and mobile-oriented experiences.

### Desktop application

The Windows desktop application is built with Electron. Its main process manages the desktop application lifecycle and native integrations, while the preload script exposes selected functionality to the renderer through a controlled bridge.

The Electron configuration enables context isolation, disables Node.js integration in the renderer, and uses a sandboxed renderer process.

### Backend and cloud services

The `api/` directory contains server-side handlers for cloud document operations, snapshot-related functionality, and Gemini integration. Firebase services provide authentication, database access, and cloud storage.

Private server credentials and provider API keys should be configured in the deployment environment, not committed to source control.

## Repository layout

```text
Trexel-PDF-Web-Editor/
|
+-- api/
|   +-- cloud-documents.js
|   +-- snapshot-cloud.js
|   +-- gemini.js
|   +-- firebase-config.js
|
+-- Asset/
|   +-- Font/
|       +-- Microsoft Aptos Fonts/
|
+-- Trexel PDF/
|   +-- electron/
|   |   +-- main.cjs
|   |   +-- preload.cjs
|   |
|   +-- installer/
|   +-- build/
|   +-- PDF editorView.html
|   +-- auth-dialog.css
|   +-- package.json
|
+-- main.html
+-- PDF editorView.html
+-- PDF_editorView_mobile.html
```

The web and desktop builds have separate editor entry files. The desktop-specific Electron code and packaging configuration are located in `Trexel PDF/`.

## Run the desktop application

### Requirements

- Windows for the intended Windows desktop build.
- Node.js 20 or later.
- npm.

### Install dependencies

```bash
git clone https://github.com/trex-coder/Trexel-PDF-Web-Editor.git
cd "Trexel-PDF-Web-Editor/Trexel PDF"
npm install
```

### Start the application

```bash
npm start
```

### Build for Windows

Create a Windows installer:

```bash
npm run build:win
```

Create a portable Windows build:

```bash
npm run build:portable
```

Build the web-installer variant:

```bash
npm run build:web-installer
```

Build artifacts are written to the desktop project's `release/` directory.

### Run the installer test

```bash
npm run test:installer
```

## Web deployment and configuration

The web application uses browser assets alongside serverless API handlers. Deploy the frontend and API routes to a compatible hosting environment, and configure the required services before enabling cloud and project-powered AI functionality.

Depending on the features being deployed, configuration may require:

- Firebase project settings.
- Firebase Admin service-account credentials.
- Firebase Realtime Database and Cloud Storage configuration.
- A server-side Gemini API key for the project-powered Gemini integration.
- Provider API keys when using user-configured AI providers.

**Security:** Never commit Firebase service-account JSON, private API keys, or other server secrets. Store them as environment variables in the deployment platform. Client-side Firebase configuration is not a substitute for securing database and storage rules.

## Development notes

- The web and desktop versions use separate editor HTML entry points.
- The desktop application is packaged for Windows x64 using Electron Builder.
- Some editor dependencies are loaded from external CDNs.
- Cloud document and AI features depend on their corresponding backend services and credentials.
- The web and desktop experiences may not expose exactly the same capabilities.

## Contributing

Bug reports, suggestions, and improvements are welcome. Please open an issue with steps to reproduce a problem or a clear description of the proposed change. Pull requests should include a concise explanation of what changed and why.

## License

Please check the repository's license file and notices for the terms governing use, modification, and redistribution.

---

**Trexel PDF**  
*One workspace. More control over your documents.*
