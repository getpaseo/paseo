/** Settings → MCP Server, the "Connect an app" sheet, and the sign-in approval prompt. */
const en = {
  title: "MCP Server",
  unavailable: "Connect to this host to change MCP Server.",
  unsupported: "Update this host to run the MCP Server.",
  loadFailed: "Could not load MCP Server: {{message}}",
  server: {
    section: "Server",
    enable: "Enable MCP Server",
    enableHint: "Expose Paseo tools over HTTP on a dedicated listener",
    statusListening: "Listening",
    statusStopped: "Stopped",
    statusError: "Error",
    listener: "Listen address",
    listenerHint:
      "127.0.0.1 accepts this computer only. 0.0.0.0 also accepts other devices on your network.",
    listenerError: "The listener could not start: {{message}}",
    host: "Address",
    port: "Port",
    invalidPort: "Enter a port from 1 to 65535.",
    saveFailed: "Could not save: {{message}}",
    tunnel: "Tunnel",
    tunnelHint: "Adds a public HTTPS address for apps that run in the cloud",
    tunnelNone: "None",
    tunnelStarting: "Starting the tunnel…",
    tunnelError: "The tunnel failed: {{message}}",
    tunnelEphemeral:
      "This tunnel's address changes when it restarts. Apps saved with the old address must connect again. For apps you keep, use a tunnel with a fixed address or a public URL.",
    publicUrl: "Public URL",
    publicUrlHint: "Your own HTTPS address that forwards to the listener, such as a reverse proxy",
    publicUrlNone: "Not set",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "Clear",
  },
  network: {
    section: "Network",
  },
  urls: {
    public: "Public URL",
    tunnel: "Tunnel",
    network: "This network",
    local: "This computer",
    none: "Turn on MCP Server to get a URL.",
    connect: "Connect an app",
    connectHint: "Steps for Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Cursor, and Claude Code",
  },
  guides: {
    section: "Setup guides",
    none: "Turn on MCP Server to view setup steps.",
  },
  auth: {
    section: "Authentication",
    oauth: "OAuth 2.1",
    oauthHint: "Apps sign in through Paseo and wait for your approval",
    bearerTokens: "Bearer tokens",
    bearerTokensHint: "Static tokens for scripts and clients without OAuth",
    noAuthTitle: "Authentication is off",
    noAuthDescription:
      "Clients that can reach an MCP URL connect without signing in using the default access below.",
    defaultAccess: "Default access",
    defaultAccessNone: "None (no tools)",
    defaultAccessNoneHint: "No tools are exposed until you choose an access level",
    defaultAccessCustom: "Custom",
  },
  access: {
    empty: "No apps or tokens yet.",
    signedIn: "Signed in",
    token: "Token",
    lastUsed: "Last used {{time}}",
    neverUsed: "Never used",
    revoke: "Revoke",
    revokeTitle: "Revoke {{label}}?",
    revokeMessage: "{{label}} loses access right away. To use it again, connect it again.",
    revokeFailed: "Could not revoke: {{message}}",
    createToken: "Create token",
    createTokenHint: "For scripts and clients that use a static Bearer token",
    createCode: "Create approval code",
    createCodeHint: "Approves one sign-in from its browser page when no Paseo app is nearby",
    review: "Review",
    loadFailed: "Could not load authentication state: {{message}}",
  },
  presets: {
    label: "Access",
    read: "Read-only",
    orchestrate: "Orchestrate",
    full: "Full",
    readHint: "Sees hosts, workspaces, and agents.",
    orchestrateHint: "Also starts agents and sends them prompts.",
    fullHint: "Also creates and archives workspaces and manages schedules.",
  },
  approval: {
    title: "Approve a sign-in",
    description: "{{app}} wants to use Paseo tools on {{host}}.",
    app: "App",
    returnsTo: "Returns to",
    codeHint: "Approve only if the sign-in page shows the same code.",
    approve: "Approve",
    deny: "Deny",
    failed: "Could not answer the sign-in: {{message}}",
  },
  token: {
    title: "Create token",
    name: "Name",
    namePlaceholder: "My app",
    create: "Create token",
    copyNow: "Copy this token now. Paseo keeps only a fingerprint and cannot show it again.",
    failed: "Could not create the token: {{message}}",
  },
  code: {
    title: "Create approval code",
    hint: "Enter the code on the sign-in page under Enter an approval code. It works once and expires in 10 minutes.",
    create: "Create code",
    failed: "Could not create the code: {{message}}",
  },
  connect: {
    title: "Connect an app",
    other: "Other MCP app",
    url: "MCP URL",
    config: "Setup",
    needsPublic: "{{app}} connects from the internet. Choose a tunnel or set a public URL first.",
    oauthRequired: "{{app}} requires OAuth 2.1. Turn on OAuth 2.1 under Authentication first.",
    noAuthNotice:
      "Authentication is off. Anyone who can reach this URL can connect without a token.",
    steps: {
      claude:
        "In Claude, open Settings, then Connectors.\nChoose Add custom connector and paste the MCP URL.\nChoose Connect, then approve the sign-in in Paseo.",
      chatgpt:
        "In ChatGPT, turn on developer mode under Settings, Apps.\nCreate an app, paste the MCP URL, and choose OAuth.\nApprove the sign-in in Paseo.",
      poke: "In Poke, open poke.com/integrations/new and paste the MCP URL.\nLeave API Key empty and choose Create Integration.\nConnect and approve the sign-in in Paseo.",
      grok: "Add a remote MCP server with the MCP URL.\nChoose Connect to sign in with OAuth.\nApprove the sign-in in Paseo.",
      openclaw:
        "Run the command below to save Paseo.\nRun openclaw mcp login paseo, or choose Sign in in the Control UI.\nApprove the sign-in in Paseo.",
      "claude-code":
        "Run the command below in a terminal.\nIn Claude Code, run /mcp, choose paseo, and sign in.\nApprove the sign-in in Paseo.",
      cursor:
        "Add the setup below to ~/.cursor/mcp.json.\nIn Cursor's MCP settings, sign in to paseo.\nApprove the sign-in in Paseo.",
      other:
        "Add a remote MCP server with the MCP URL. Paseo supports OAuth 2.1 sign-in.\nIf the app cannot sign in with OAuth, create a Bearer token below.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "Create a token below.\nIn Poke, open poke.com/integrations/new and paste the MCP URL.\nPaste the token into API Key and choose Create Integration.",
      grok: "Create a token below.\nAdd a remote MCP server with the MCP URL.\nSend the token as a Bearer token in the Authorization header.",
      openclaw:
        "Create a token below.\nRun the command below to save Paseo with the Authorization header.",
      "claude-code": "Create a token below.\nRun the command below in a terminal.",
      cursor: "Create a token below.\nAdd the setup below to ~/.cursor/mcp.json.",
      other:
        "Create a token below.\nAdd a remote MCP server with the MCP URL and send the token as a Bearer token.",
    },
    noAuthSteps: {
      claude:
        "In Claude, open Settings, then Connectors.\nChoose Add custom connector, paste the MCP URL, and choose Connect.",
      chatgpt:
        "In ChatGPT, turn on developer mode under Settings, Apps.\nCreate an app, paste the MCP URL, and choose No authentication.",
      poke: "In Poke, open poke.com/integrations/new and paste the MCP URL.\nLeave API Key empty and choose Create Integration.",
      grok: "Add a remote MCP server with the MCP URL and no authentication.",
      openclaw: "Run the command below to save Paseo without authentication.",
      "claude-code": "Run the command below in a terminal.",
      cursor: "Add the setup below to ~/.cursor/mcp.json.",
      other: "Add a remote MCP server with the MCP URL.",
    },
  },
};

type McpServerStrings = typeof en;

const ar: McpServerStrings = {
  title: "خادم MCP",
  unavailable: "اتصل بهذا المضيف لتغيير إعدادات خادم MCP.",
  unsupported: "حدّث هذا المضيف لتشغيل خادم MCP.",
  loadFailed: "تعذّر تحميل خادم MCP: {{message}}",
  server: {
    section: "الخادم",
    enable: "تفعيل خادم MCP",
    enableHint: "إتاحة أدوات Paseo عبر HTTP على منفذ استماع مخصّص",
    statusListening: "يستمع",
    statusStopped: "متوقف",
    statusError: "خطأ",
    listener: "عنوان الاستماع",
    listenerHint: "يقبل 127.0.0.1 هذا الكمبيوتر فقط. ويقبل 0.0.0.0 أيضًا الأجهزة الأخرى على شبكتك.",
    listenerError: "تعذّر بدء الاستماع: {{message}}",
    host: "العنوان",
    port: "المنفذ",
    invalidPort: "أدخل منفذًا من 1 إلى 65535.",
    saveFailed: "تعذّر الحفظ: {{message}}",
    tunnel: "النفق",
    tunnelHint: "يضيف عنوان HTTPS عامًا للتطبيقات التي تعمل في السحابة",
    tunnelNone: "لا شيء",
    tunnelStarting: "جارٍ بدء النفق…",
    tunnelError: "فشل النفق: {{message}}",
    tunnelEphemeral:
      "يتغيّر عنوان هذا النفق عند إعادة تشغيله. يجب أن تتصل التطبيقات المحفوظة بالعنوان القديم من جديد. للتطبيقات التي تحتفظ بها، استخدم نفقًا بعنوان ثابت أو عنوان URL عامًا.",
    publicUrl: "عنوان URL العام",
    publicUrlHint: "عنوان HTTPS خاص بك يعيد التوجيه إلى عنوان الاستماع، مثل وكيل عكسي",
    publicUrlNone: "غير محدد",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "مسح",
  },
  network: {
    section: "الشبكة",
  },
  urls: {
    public: "عنوان URL العام",
    tunnel: "النفق",
    network: "هذه الشبكة",
    local: "هذا الكمبيوتر",
    none: "شغّل خادم MCP للحصول على عنوان URL.",
    connect: "ربط تطبيق",
    connectHint: "خطوات Claude وChatGPT وPoke وGrok Bot وOpenClaw وCursor وClaude Code",
  },
  guides: {
    section: "أدلة الإعداد",
    none: "شغّل خادم MCP لعرض خطوات الإعداد.",
  },
  auth: {
    section: "المصادقة",
    oauth: "OAuth 2.1",
    oauthHint: "تسجّل التطبيقات الدخول عبر Paseo وتنتظر موافقتك",
    bearerTokens: "رموز Bearer",
    bearerTokensHint: "رموز ثابتة للنصوص البرمجية والعملاء بدون OAuth",
    noAuthTitle: "المصادقة متوقفة",
    noAuthDescription:
      "يتصل أي عميل يصل إلى عنوان MCP دون تسجيل الدخول باستخدام صلاحيات الوصول الافتراضية أدناه.",
    defaultAccess: "الوصول الافتراضي",
    defaultAccessNone: "لا شيء (بدون أدوات)",
    defaultAccessNoneHint: "لا تظهر أي أدوات حتى تختار مستوى الوصول",
    defaultAccessCustom: "مخصّص",
  },
  access: {
    empty: "لا توجد تطبيقات أو رموز وصول بعد.",
    signedIn: "مسجّل الدخول",
    token: "رمز وصول",
    lastUsed: "آخر استخدام: {{time}}",
    neverUsed: "لم يُستخدم بعد",
    revoke: "إلغاء الوصول",
    revokeTitle: "إلغاء وصول {{label}}؟",
    revokeMessage: "يفقد {{label}} الوصول فورًا. لاستخدامه مرة أخرى، اربطه من جديد.",
    revokeFailed: "تعذّر إلغاء الوصول: {{message}}",
    createToken: "إنشاء رمز وصول",
    createTokenHint: "للنصوص البرمجية والعملاء التي تستخدم رمز Bearer ثابتًا",
    createCode: "إنشاء رمز موافقة",
    createCodeHint:
      "يوافق على تسجيل دخول واحد من صفحته في المتصفح عندما لا يكون تطبيق Paseo قريبًا منك",
    review: "مراجعة",
    loadFailed: "تعذّر تحميل حالة المصادقة: {{message}}",
  },
  presets: {
    label: "الوصول",
    read: "قراءة فقط",
    orchestrate: "التنسيق",
    full: "كامل",
    readHint: "يرى المضيفين ومساحات العمل والوكلاء.",
    orchestrateHint: "ويبدأ أيضًا الوكلاء ويرسل إليهم التعليمات.",
    fullHint: "وينشئ أيضًا مساحات العمل ويؤرشفها ويدير الجداول الزمنية.",
  },
  approval: {
    title: "الموافقة على تسجيل الدخول",
    description: "يريد {{app}} استخدام أدوات Paseo على {{host}}.",
    app: "التطبيق",
    returnsTo: "يعود إلى",
    codeHint: "وافق فقط إذا كانت صفحة تسجيل الدخول تعرض الرمز نفسه.",
    approve: "موافقة",
    deny: "رفض",
    failed: "تعذّر الرد على تسجيل الدخول: {{message}}",
  },
  token: {
    title: "إنشاء رمز وصول",
    name: "الاسم",
    namePlaceholder: "تطبيقي",
    create: "إنشاء رمز الوصول",
    copyNow: "انسخ رمز الوصول هذا الآن. يحتفظ Paseo ببصمته فقط ولا يمكنه عرضه مرة أخرى.",
    failed: "تعذّر إنشاء رمز الوصول: {{message}}",
  },
  code: {
    title: "إنشاء رمز موافقة",
    hint: "أدخل الرمز في صفحة تسجيل الدخول ضمن Enter an approval code. يعمل مرة واحدة وتنتهي صلاحيته خلال 10 دقائق.",
    create: "إنشاء الرمز",
    failed: "تعذّر إنشاء الرمز: {{message}}",
  },
  connect: {
    title: "ربط تطبيق",
    other: "تطبيق MCP آخر",
    url: "عنوان URL لـ MCP",
    config: "الإعداد",
    needsPublic: "يتصل {{app}} من الإنترنت. اختر نفقًا أو عيّن عنوان URL عامًا أولًا.",
    oauthRequired: "يتطلب {{app}} تفعيل OAuth 2.1. فعّل OAuth 2.1 ضمن المصادقة أولًا.",
    noAuthNotice: "المصادقة متوقفة. يمكن لأي عميل يصل إلى هذا العنوان الاتصال دون رمز.",
    steps: {
      claude:
        "في Claude، افتح Settings ثم Connectors.\nاختر Add custom connector والصق عنوان URL لـ MCP.\nاختر Connect، ثم وافق على تسجيل الدخول في Paseo.",
      chatgpt:
        "في ChatGPT، فعّل developer mode من Settings، Apps.\nأنشئ تطبيقًا، والصق عنوان URL لـ MCP، واختر OAuth.\nوافق على تسجيل الدخول في Paseo.",
      poke: "في Poke، افتح poke.com/integrations/new والصق عنوان URL لـ MCP.\nاترك حقل API Key فارغًا واختر Create Integration.\nاتصل ووافق على تسجيل الدخول في Paseo.",
      grok: "أضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP.\nاختر Connect لتسجيل الدخول عبر OAuth.\nوافق على تسجيل الدخول في Paseo.",
      openclaw:
        "شغّل الأمر أدناه لحفظ Paseo.\nشغّل openclaw mcp login paseo، أو اختر Sign in في واجهة التحكم.\nوافق على تسجيل الدخول في Paseo.",
      "claude-code":
        "شغّل الأمر أدناه في الطرفية.\nفي Claude Code، شغّل /mcp، واختر paseo، وسجّل الدخول.\nوافق على تسجيل الدخول في Paseo.",
      cursor:
        "أضف الإعداد أدناه إلى ~/.cursor/mcp.json.\nفي إعدادات MCP في Cursor، سجّل الدخول إلى paseo.\nوافق على تسجيل الدخول في Paseo.",
      other:
        "أضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP. يدعم Paseo تسجيل الدخول عبر OAuth 2.1.\nإذا تعذّر على التطبيق تسجيل الدخول عبر OAuth، فأنشئ رمز Bearer أدناه.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "أنشئ رمز وصول أدناه.\nفي Poke، افتح poke.com/integrations/new والصق عنوان URL لـ MCP.\nالصق الرمز في API Key واختر Create Integration.",
      grok: "أنشئ رمز وصول أدناه.\nأضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP.\nأرسل رمز الوصول كرمز Bearer في ترويسة Authorization.",
      openclaw: "أنشئ رمز وصول أدناه.\nشغّل الأمر أدناه لحفظ Paseo مع ترويسة Authorization.",
      "claude-code": "أنشئ رمز وصول أدناه.\nشغّل الأمر أدناه في الطرفية.",
      cursor: "أنشئ رمز وصول أدناه.\nأضف الإعداد أدناه إلى ~/.cursor/mcp.json.",
      other:
        "أنشئ رمز وصول أدناه.\nأضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP وأرسله كرمز Bearer.",
    },
    noAuthSteps: {
      claude:
        "في Claude، افتح Settings ثم Connectors.\nاختر Add custom connector، والصق عنوان URL لـ MCP، واختر Connect.",
      chatgpt:
        "في ChatGPT، فعّل developer mode من Settings، Apps.\nأنشئ تطبيقًا، والصق عنوان URL لـ MCP، واختر بدون مصادقة.",
      poke: "في Poke، افتح poke.com/integrations/new والصق عنوان URL لـ MCP.\nاترك حقل API Key فارغًا واختر Create Integration.",
      grok: "أضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP بدون مصادقة.",
      openclaw: "شغّل الأمر أدناه لحفظ Paseo بدون مصادقة.",
      "claude-code": "شغّل الأمر أدناه في الطرفية.",
      cursor: "أضف الإعداد أدناه إلى ~/.cursor/mcp.json.",
      other: "أضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP.",
    },
  },
};

const es: McpServerStrings = {
  title: "Servidor MCP",
  unavailable: "Conéctate a este host para cambiar el Servidor MCP.",
  unsupported: "Actualiza este host para ejecutar el Servidor MCP.",
  loadFailed: "No se pudo cargar el Servidor MCP: {{message}}",
  server: {
    section: "Servidor",
    enable: "Activar Servidor MCP",
    enableHint: "Expone las herramientas de Paseo por HTTP en un puerto dedicado",
    statusListening: "Escuchando",
    statusStopped: "Detenido",
    statusError: "Error",
    listener: "Dirección de escucha",
    listenerHint:
      "127.0.0.1 solo acepta este equipo. 0.0.0.0 también acepta otros dispositivos de tu red.",
    listenerError: "No se pudo iniciar la escucha: {{message}}",
    host: "Dirección",
    port: "Puerto",
    invalidPort: "Introduce un puerto entre 1 y 65535.",
    saveFailed: "No se pudo guardar: {{message}}",
    tunnel: "Túnel",
    tunnelHint: "Añade una dirección HTTPS pública para apps que se ejecutan en la nube",
    tunnelNone: "Ninguno",
    tunnelStarting: "Iniciando el túnel…",
    tunnelError: "El túnel falló: {{message}}",
    tunnelEphemeral:
      "La dirección de este túnel cambia cuando se reinicia. Las apps guardadas con la dirección anterior deben volver a conectarse. Para las apps que vayas a conservar, usa un túnel con dirección fija o una URL pública.",
    publicUrl: "URL pública",
    publicUrlHint: "Tu propia dirección HTTPS que reenvía a la escucha, como un proxy inverso",
    publicUrlNone: "Sin definir",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "Borrar",
  },
  network: {
    section: "Red",
  },
  urls: {
    public: "URL pública",
    tunnel: "Túnel",
    network: "Esta red",
    local: "Este equipo",
    none: "Activa el Servidor MCP para obtener una URL.",
    connect: "Conectar una app",
    connectHint: "Pasos para Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Cursor y Claude Code",
  },
  guides: {
    section: "Guías de configuración",
    none: "Activa el Servidor MCP para ver los pasos de configuración.",
  },
  auth: {
    section: "Autenticación",
    oauth: "OAuth 2.1",
    oauthHint: "Las apps inician sesión en Paseo y esperan tu aprobación",
    bearerTokens: "Tokens Bearer",
    bearerTokensHint: "Tokens estáticos para scripts y clientes sin OAuth",
    noAuthTitle: "La autenticación está desactivada",
    noAuthDescription:
      "Los clientes que alcancen una URL de MCP se conectan sin iniciar sesión con el acceso predeterminado de abajo.",
    defaultAccess: "Acceso predeterminado",
    defaultAccessNone: "Ninguno (sin herramientas)",
    defaultAccessNoneHint: "No se exponen herramientas hasta que elijas un nivel de acceso",
    defaultAccessCustom: "Personalizado",
  },
  access: {
    empty: "Aún no hay apps ni tokens.",
    signedIn: "Sesión iniciada",
    token: "Token",
    lastUsed: "Último uso: {{time}}",
    neverUsed: "Nunca usada",
    revoke: "Revocar",
    revokeTitle: "¿Revocar {{label}}?",
    revokeMessage:
      "{{label}} pierde el acceso de inmediato. Vuelve a conectar la app para usarla de nuevo.",
    revokeFailed: "No se pudo revocar: {{message}}",
    createToken: "Crear token",
    createTokenHint: "Para scripts y clientes que usan un token Bearer estático",
    createCode: "Crear código de aprobación",
    createCodeHint:
      "Aprueba un inicio de sesión desde su página del navegador cuando no tienes una app de Paseo a mano",
    review: "Revisar",
    loadFailed: "No se pudo cargar el estado de autenticación: {{message}}",
  },
  presets: {
    label: "Acceso",
    read: "Solo lectura",
    orchestrate: "Orquestar",
    full: "Completo",
    readHint: "Ve hosts, workspaces y agentes.",
    orchestrateHint: "Además inicia agentes y les envía prompts.",
    fullHint: "Además crea y archiva workspaces y gestiona programaciones.",
  },
  approval: {
    title: "Aprobar un inicio de sesión",
    description: "{{app}} quiere usar las herramientas de Paseo en {{host}}.",
    app: "App",
    returnsTo: "Vuelve a",
    codeHint: "Aprueba solo si la página de inicio de sesión muestra el mismo código.",
    approve: "Aprobar",
    deny: "Denegar",
    failed: "No se pudo responder al inicio de sesión: {{message}}",
  },
  token: {
    title: "Crear token",
    name: "Nombre",
    namePlaceholder: "Mi app",
    create: "Crear token",
    copyNow: "Copia este token ahora. Paseo solo guarda una huella y no puede volver a mostrarlo.",
    failed: "No se pudo crear el token: {{message}}",
  },
  code: {
    title: "Crear código de aprobación",
    hint: "Introduce el código en la página de inicio de sesión, en Enter an approval code. Funciona una sola vez y caduca en 10 minutos.",
    create: "Crear código",
    failed: "No se pudo crear el código: {{message}}",
  },
  connect: {
    title: "Conectar una app",
    other: "Otra app MCP",
    url: "URL de MCP",
    config: "Configuración",
    needsPublic:
      "{{app}} se conecta desde internet. Primero elige un túnel o define una URL pública.",
    oauthRequired: "{{app}} requiere OAuth 2.1. Activa OAuth 2.1 en Autenticación primero.",
    noAuthNotice:
      "La autenticación está desactivada. Cualquiera que alcance esta URL puede conectarse sin token.",
    steps: {
      claude:
        "En Claude, abre Settings y luego Connectors.\nElige Add custom connector y pega la URL de MCP.\nElige Connect y aprueba el inicio de sesión en Paseo.",
      chatgpt:
        "En ChatGPT, activa developer mode en Settings, Apps.\nCrea una app, pega la URL de MCP y elige OAuth.\nAprueba el inicio de sesión en Paseo.",
      poke: "En Poke, abre poke.com/integrations/new y pega la URL de MCP.\nDeja API Key vacío y elige Create Integration.\nConecta y aprueba el inicio de sesión en Paseo.",
      grok: "Añade un servidor MCP remoto con la URL de MCP.\nElige Connect para iniciar sesión con OAuth.\nAprueba el inicio de sesión en Paseo.",
      openclaw:
        "Ejecuta el comando de abajo para guardar Paseo.\nEjecuta openclaw mcp login paseo o elige Sign in en la interfaz de control.\nAprueba el inicio de sesión en Paseo.",
      "claude-code":
        "Ejecuta el comando de abajo en una terminal.\nEn Claude Code, ejecuta /mcp, elige paseo e inicia sesión.\nAprueba el inicio de sesión en Paseo.",
      cursor:
        "Añade la configuración de abajo a ~/.cursor/mcp.json.\nEn los ajustes de MCP de Cursor, inicia sesión en paseo.\nAprueba el inicio de sesión en Paseo.",
      other:
        "Añade un servidor MCP remoto con la URL de MCP. Paseo admite inicio de sesión con OAuth 2.1.\nSi la app no puede iniciar sesión con OAuth, crea un token Bearer abajo.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "Crea un token abajo.\nEn Poke, abre poke.com/integrations/new y pega la URL de MCP.\nPega el token en API Key y elige Create Integration.",
      grok: "Crea un token abajo.\nAñade un servidor MCP remoto con la URL de MCP.\nEnvía el token como token Bearer en el encabezado Authorization.",
      openclaw:
        "Crea un token abajo.\nEjecuta el comando de abajo para guardar Paseo con el encabezado Authorization.",
      "claude-code": "Crea un token abajo.\nEjecuta el comando de abajo en una terminal.",
      cursor: "Crea un token abajo.\nAñade la configuración de abajo a ~/.cursor/mcp.json.",
      other:
        "Crea un token abajo.\nAñade un servidor MCP remoto con la URL de MCP y envíalo como token Bearer.",
    },
    noAuthSteps: {
      claude:
        "En Claude, abre Settings y luego Connectors.\nElige Add custom connector, pega la URL de MCP y elige Connect.",
      chatgpt:
        "En ChatGPT, activa developer mode en Settings, Apps.\nCrea una app, pega la URL de MCP y elige sin autenticación.",
      poke: "En Poke, abre poke.com/integrations/new y pega la URL de MCP.\nDeja API Key vacío y elige Create Integration.",
      grok: "Añade un servidor MCP remoto con la URL de MCP y sin autenticación.",
      openclaw: "Ejecuta el comando de abajo para guardar Paseo sin autenticación.",
      "claude-code": "Ejecuta el comando de abajo en una terminal.",
      cursor: "Añade la configuración de abajo a ~/.cursor/mcp.json.",
      other: "Añade un servidor MCP remoto con la URL de MCP.",
    },
  },
};

const fr: McpServerStrings = {
  title: "Serveur MCP",
  unavailable: "Connectez-vous à cet hôte pour modifier le Serveur MCP.",
  unsupported: "Mettez cet hôte à jour pour exécuter le Serveur MCP.",
  loadFailed: "Impossible de charger le Serveur MCP : {{message}}",
  server: {
    section: "Serveur",
    enable: "Activer le Serveur MCP",
    enableHint: "Expose les outils Paseo en HTTP sur un port d’écoute dédié",
    statusListening: "À l’écoute",
    statusStopped: "Arrêté",
    statusError: "Erreur",
    listener: "Adresse d’écoute",
    listenerHint:
      "127.0.0.1 n’accepte que cet ordinateur. 0.0.0.0 accepte aussi les autres appareils de votre réseau.",
    listenerError: "L’écoute n’a pas pu démarrer : {{message}}",
    host: "Adresse",
    port: "Port",
    invalidPort: "Saisissez un port entre 1 et 65535.",
    saveFailed: "Impossible d’enregistrer : {{message}}",
    tunnel: "Tunnel",
    tunnelHint: "Ajoute une adresse HTTPS publique pour les apps qui tournent dans le cloud",
    tunnelNone: "Aucun",
    tunnelStarting: "Démarrage du tunnel…",
    tunnelError: "Le tunnel a échoué : {{message}}",
    tunnelEphemeral:
      "L’adresse de ce tunnel change à chaque redémarrage. Les apps enregistrées avec l’ancienne adresse doivent se reconnecter. Pour les apps que vous gardez, utilisez un tunnel à adresse fixe ou une URL publique.",
    publicUrl: "URL publique",
    publicUrlHint:
      "Votre propre adresse HTTPS qui redirige vers l’adresse d’écoute, comme un reverse proxy",
    publicUrlNone: "Non définie",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "Effacer",
  },
  network: {
    section: "Réseau",
  },
  urls: {
    public: "URL publique",
    tunnel: "Tunnel",
    network: "Ce réseau",
    local: "Cet ordinateur",
    none: "Activez le Serveur MCP pour obtenir une URL.",
    connect: "Connecter une app",
    connectHint: "Étapes pour Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Cursor et Claude Code",
  },
  guides: {
    section: "Guides de configuration",
    none: "Activez le Serveur MCP pour voir les étapes de configuration.",
  },
  auth: {
    section: "Authentification",
    oauth: "OAuth 2.1",
    oauthHint: "Les apps se connectent via Paseo et attendent votre approbation",
    bearerTokens: "Jetons Bearer",
    bearerTokensHint: "Jetons statiques pour les scripts et clients sans OAuth",
    noAuthTitle: "L’authentification est désactivée",
    noAuthDescription:
      "Les clients qui atteignent une URL MCP se connectent sans s’authentifier avec l’accès par défaut ci-dessous.",
    defaultAccess: "Accès par défaut",
    defaultAccessNone: "Aucun (aucun outil)",
    defaultAccessNoneHint:
      "Aucun outil n’est exposé tant que vous ne choisissez pas un niveau d’accès",
    defaultAccessCustom: "Personnalisé",
  },
  access: {
    empty: "Aucune app ni aucun jeton pour l’instant.",
    signedIn: "Authentifiée",
    token: "Jeton",
    lastUsed: "Dernière utilisation : {{time}}",
    neverUsed: "Jamais utilisée",
    revoke: "Révoquer",
    revokeTitle: "Révoquer {{label}} ?",
    revokeMessage:
      "{{label}} perd l’accès immédiatement. Reconnectez l’app pour l’utiliser à nouveau.",
    revokeFailed: "Impossible de révoquer : {{message}}",
    createToken: "Créer un jeton",
    createTokenHint: "Pour les scripts et clients qui utilisent un jeton Bearer statique",
    createCode: "Créer un code d’approbation",
    createCodeHint:
      "Approuve une connexion depuis sa page de navigateur quand aucune app Paseo n’est à portée de main",
    review: "Examiner",
    loadFailed: "Impossible de charger l’état d’authentification : {{message}}",
  },
  presets: {
    label: "Accès",
    read: "Lecture seule",
    orchestrate: "Orchestration",
    full: "Complet",
    readHint: "Voit les hôtes, les workspaces et les agents.",
    orchestrateHint: "Lance aussi des agents et leur envoie des prompts.",
    fullHint: "Crée et archive aussi des workspaces et gère les planifications.",
  },
  approval: {
    title: "Approuver une connexion",
    description: "{{app}} veut utiliser les outils Paseo sur {{host}}.",
    app: "App",
    returnsTo: "Redirige vers",
    codeHint: "N’approuvez que si la page de connexion affiche le même code.",
    approve: "Approuver",
    deny: "Refuser",
    failed: "Impossible de répondre à la connexion : {{message}}",
  },
  token: {
    title: "Créer un jeton",
    name: "Nom",
    namePlaceholder: "Mon app",
    create: "Créer le jeton",
    copyNow:
      "Copiez ce jeton maintenant. Paseo n’en garde qu’une empreinte et ne pourra plus l’afficher.",
    failed: "Impossible de créer le jeton : {{message}}",
  },
  code: {
    title: "Créer un code d’approbation",
    hint: "Saisissez le code sur la page de connexion, sous Enter an approval code. Il ne fonctionne qu’une fois et expire dans 10 minutes.",
    create: "Créer le code",
    failed: "Impossible de créer le code : {{message}}",
  },
  connect: {
    title: "Connecter une app",
    other: "Autre app MCP",
    url: "URL MCP",
    config: "Configuration",
    needsPublic:
      "{{app}} se connecte depuis Internet. Choisissez d’abord un tunnel ou définissez une URL publique.",
    oauthRequired: "{{app}} nécessite OAuth 2.1. Activez d’abord OAuth 2.1 sous Authentification.",
    noAuthNotice:
      "L’authentification est désactivée. Toute personne pouvant atteindre cette URL peut se connecter sans jeton.",
    steps: {
      claude:
        "Dans Claude, ouvrez Settings, puis Connectors.\nChoisissez Add custom connector et collez l’URL MCP.\nChoisissez Connect, puis approuvez la connexion dans Paseo.",
      chatgpt:
        "Dans ChatGPT, activez developer mode dans Settings, Apps.\nCréez une app, collez l’URL MCP et choisissez OAuth.\nApprouvez la connexion dans Paseo.",
      poke: "Dans Poke, ouvrez poke.com/integrations/new et collez l’URL MCP.\nLaissez API Key vide et choisissez Create Integration.\nConnectez-vous et approuvez la connexion dans Paseo.",
      grok: "Ajoutez un serveur MCP distant avec l’URL MCP.\nChoisissez Connect pour vous connecter via OAuth.\nApprouvez la connexion dans Paseo.",
      openclaw:
        "Exécutez la commande ci-dessous pour enregistrer Paseo.\nLancez openclaw mcp login paseo ou choisissez Sign in dans l’interface de contrôle.\nApprouvez la connexion dans Paseo.",
      "claude-code":
        "Exécutez la commande ci-dessous dans un terminal.\nDans Claude Code, lancez /mcp, choisissez paseo et connectez-vous.\nApprouvez la connexion dans Paseo.",
      cursor:
        "Ajoutez la configuration ci-dessous à ~/.cursor/mcp.json.\nDans les réglages MCP de Cursor, connectez-vous à paseo.\nApprouvez la connexion dans Paseo.",
      other:
        "Ajoutez un serveur MCP distant avec l’URL MCP. Paseo prend en charge la connexion OAuth 2.1.\nSi l’app ne peut pas se connecter via OAuth, créez un jeton Bearer ci-dessous.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "Créez un jeton ci-dessous.\nDans Poke, ouvrez poke.com/integrations/new et collez l’URL MCP.\nCollez le jeton dans API Key et choisissez Create Integration.",
      grok: "Créez un jeton ci-dessous.\nAjoutez un serveur MCP distant avec l’URL MCP.\nEnvoyez le jeton comme jeton Bearer dans l’en-tête Authorization.",
      openclaw:
        "Créez un jeton ci-dessous.\nExécutez la commande ci-dessous pour enregistrer Paseo avec l’en-tête Authorization.",
      "claude-code":
        "Créez un jeton ci-dessous.\nExécutez la commande ci-dessous dans un terminal.",
      cursor:
        "Créez un jeton ci-dessous.\nAjoutez la configuration ci-dessous à ~/.cursor/mcp.json.",
      other:
        "Créez un jeton ci-dessous.\nAjoutez un serveur MCP distant avec l’URL MCP et envoyez le jeton comme jeton Bearer.",
    },
    noAuthSteps: {
      claude:
        "Dans Claude, ouvrez Settings, puis Connectors.\nChoisissez Add custom connector, collez l’URL MCP et choisissez Connect.",
      chatgpt:
        "Dans ChatGPT, activez developer mode dans Settings, Apps.\nCréez une app, collez l’URL MCP et choisissez sans authentification.",
      poke: "Dans Poke, ouvrez poke.com/integrations/new et collez l’URL MCP.\nLaissez API Key vide et choisissez Create Integration.",
      grok: "Ajoutez un serveur MCP distant avec l’URL MCP sans authentification.",
      openclaw: "Exécutez la commande ci-dessous pour enregistrer Paseo sans authentification.",
      "claude-code": "Exécutez la commande ci-dessous dans un terminal.",
      cursor: "Ajoutez la configuration ci-dessous à ~/.cursor/mcp.json.",
      other: "Ajoutez un serveur MCP distant avec l’URL MCP.",
    },
  },
};

const ja: McpServerStrings = {
  title: "MCP サーバー",
  unavailable: "MCP サーバーを変更するには、このホストに接続してください。",
  unsupported: "MCP サーバーを実行するには、このホストを更新してください。",
  loadFailed: "MCP サーバーを読み込めませんでした: {{message}}",
  server: {
    section: "サーバー",
    enable: "MCP サーバーを有効にする",
    enableHint: "専用の待ち受けポートで Paseo のツールを HTTP 公開します",
    statusListening: "待ち受け中",
    statusStopped: "停止",
    statusError: "エラー",
    listener: "待ち受けアドレス",
    listenerHint:
      "127.0.0.1 はこのコンピューターからの接続のみ受け付けます。0.0.0.0 はネットワーク上の他のデバイスからも受け付けます。",
    listenerError: "待ち受けを開始できませんでした: {{message}}",
    host: "アドレス",
    port: "ポート",
    invalidPort: "1〜65535 のポートを入力してください。",
    saveFailed: "保存できませんでした: {{message}}",
    tunnel: "トンネル",
    tunnelHint: "クラウドで動作するアプリ用に公開 HTTPS アドレスを追加します",
    tunnelNone: "なし",
    tunnelStarting: "トンネルを開始しています…",
    tunnelError: "トンネルでエラーが発生しました: {{message}}",
    tunnelEphemeral:
      "このトンネルのアドレスは再起動するたびに変わります。古いアドレスで保存したアプリは再接続が必要です。継続して使うアプリには、固定アドレスのトンネルか公開 URL を使ってください。",
    publicUrl: "公開 URL",
    publicUrlHint: "待ち受けアドレスに転送する独自の HTTPS アドレス（リバースプロキシなど）",
    publicUrlNone: "未設定",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "クリア",
  },
  network: {
    section: "ネットワーク",
  },
  urls: {
    public: "公開 URL",
    tunnel: "トンネル",
    network: "このネットワーク",
    local: "このコンピューター",
    none: "URL を取得するには MCP サーバーをオンにしてください。",
    connect: "アプリを接続",
    connectHint: "Claude、ChatGPT、Poke、Grok Bot、OpenClaw、Cursor、Claude Code の手順",
  },
  guides: {
    section: "セットアップガイド",
    none: "セットアップ手順を見るには MCP サーバーをオンにしてください。",
  },
  auth: {
    section: "認証",
    oauth: "OAuth 2.1",
    oauthHint: "アプリが Paseo 経由でサインインし、承認を待ちます",
    bearerTokens: "Bearer トークン",
    bearerTokensHint: "OAuth を使わないスクリプトやクライアント向けの静的トークン",
    noAuthTitle: "認証はオフです",
    noAuthDescription:
      "MCP URL に到達できるクライアントはサインインなしで、下のデフォルトアクセス権で接続します。",
    defaultAccess: "デフォルトアクセス",
    defaultAccessNone: "なし（ツールなし）",
    defaultAccessNoneHint: "アクセスレベルを選ぶまでツールは公開されません",
    defaultAccessCustom: "カスタム",
  },
  access: {
    empty: "接続済みのアプリやトークンはまだありません。",
    signedIn: "サインイン済み",
    token: "トークン",
    lastUsed: "最終使用: {{time}}",
    neverUsed: "未使用",
    revoke: "取り消す",
    revokeTitle: "{{label}} のアクセスを取り消しますか？",
    revokeMessage:
      "{{label}} はすぐにアクセスできなくなります。再び使うには、もう一度接続してください。",
    revokeFailed: "取り消せませんでした: {{message}}",
    createToken: "トークンを作成",
    createTokenHint: "静的な Bearer トークンを使うスクリプトやクライアント向け",
    createCode: "承認コードを作成",
    createCodeHint:
      "Paseo アプリが手元にないとき、ブラウザーのページからのサインインを 1 回承認します",
    review: "確認",
    loadFailed: "認証状態を読み込めませんでした: {{message}}",
  },
  presets: {
    label: "アクセス",
    read: "読み取り専用",
    orchestrate: "オーケストレーション",
    full: "フル",
    readHint: "ホスト、ワークスペース、エージェントを表示できます。",
    orchestrateHint: "さらにエージェントを起動し、プロンプトを送信できます。",
    fullHint: "さらにワークスペースの作成・アーカイブとスケジュールの管理ができます。",
  },
  approval: {
    title: "サインインを承認",
    description: "{{app}} が {{host}} で Paseo のツールを使おうとしています。",
    app: "アプリ",
    returnsTo: "戻り先",
    codeHint: "サインインページに同じコードが表示されている場合のみ承認してください。",
    approve: "承認",
    deny: "拒否",
    failed: "サインインに応答できませんでした: {{message}}",
  },
  token: {
    title: "トークンを作成",
    name: "名前",
    namePlaceholder: "マイアプリ",
    create: "トークンを作成",
    copyNow:
      "今すぐこのトークンをコピーしてください。Paseo はフィンガープリントのみを保存するため、再表示できません。",
    failed: "トークンを作成できませんでした: {{message}}",
  },
  code: {
    title: "承認コードを作成",
    hint: "サインインページの Enter an approval code でコードを入力してください。コードは 1 回だけ使え、10 分で期限切れになります。",
    create: "コードを作成",
    failed: "コードを作成できませんでした: {{message}}",
  },
  connect: {
    title: "アプリを接続",
    other: "その他の MCP アプリ",
    url: "MCP URL",
    config: "セットアップ",
    needsPublic:
      "{{app}} はインターネット経由で接続します。先にトンネルを選ぶか、公開 URL を設定してください。",
    oauthRequired: "{{app}} には OAuth 2.1 が必要です。先に認証で OAuth 2.1 をオンにしてください。",
    noAuthNotice: "認証はオフです。この URL に到達できるクライアントはトークンなしで接続できます。",
    steps: {
      claude:
        "Claude で Settings を開き、Connectors を開きます。\nAdd custom connector を選び、MCP URL を貼り付けます。\nConnect を選び、Paseo でサインインを承認します。",
      chatgpt:
        "ChatGPT の Settings、Apps で developer mode をオンにします。\nアプリを作成し、MCP URL を貼り付けて OAuth を選びます。\nPaseo でサインインを承認します。",
      poke: "Poke で poke.com/integrations/new を開き、MCP URL を貼り付けます。\nAPI Key は空のままにして Create Integration を選びます。\n接続し、Paseo でサインインを承認します。",
      grok: "MCP URL でリモート MCP サーバーを追加します。\nConnect を選び、OAuth でサインインします。\nPaseo でサインインを承認します。",
      openclaw:
        "下のコマンドを実行して Paseo を保存します。\nopenclaw mcp login paseo を実行するか、Control UI で Sign in を選びます。\nPaseo でサインインを承認します。",
      "claude-code":
        "下のコマンドをターミナルで実行します。\nClaude Code で /mcp を実行し、paseo を選んでサインインします。\nPaseo でサインインを承認します。",
      cursor:
        "下のセットアップを ~/.cursor/mcp.json に追加します。\nCursor の MCP 設定で paseo にサインインします。\nPaseo でサインインを承認します。",
      other:
        "MCP URL でリモート MCP サーバーを追加します。Paseo は OAuth 2.1 サインインに対応しています。\nOAuth でサインインできない場合は、下で Bearer トークンを作成してください。",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "下でトークンを作成します。\nPoke で poke.com/integrations/new を開き、MCP URL を貼り付けます。\nトークンを API Key に貼り付けて Create Integration を選びます。",
      grok: "下でトークンを作成します。\nMCP URL でリモート MCP サーバーを追加します。\nAuthorization ヘッダーの Bearer トークンとして送信します。",
      openclaw:
        "下でトークンを作成します。\n下のコマンドを実行して Authorization ヘッダー付きで Paseo を保存します。",
      "claude-code": "下でトークンを作成します。\n下のコマンドをターミナルで実行します。",
      cursor: "下でトークンを作成します。\n下のセットアップを ~/.cursor/mcp.json に追加します。",
      other:
        "下でトークンを作成します。\nMCP URL でリモート MCP サーバーを追加し、Bearer トークンとして送信します。",
    },
    noAuthSteps: {
      claude:
        "Claude で Settings を開き、Connectors を開きます。\nAdd custom connector を選び、MCP URL を貼り付けて Connect を選びます。",
      chatgpt:
        "ChatGPT の Settings、Apps で developer mode をオンにします。\nアプリを作成し、MCP URL を貼り付けて認証なしを選びます。",
      poke: "Poke で poke.com/integrations/new を開き、MCP URL を貼り付けます。\nAPI Key は空のままにして Create Integration を選びます。",
      grok: "認証なしで MCP URL のリモート MCP サーバーを追加します。",
      openclaw: "下のコマンドを実行して認証なしで Paseo を保存します。",
      "claude-code": "下のコマンドをターミナルで実行します。",
      cursor: "下のセットアップを ~/.cursor/mcp.json に追加します。",
      other: "MCP URL でリモート MCP サーバーを追加します。",
    },
  },
};

const ko: McpServerStrings = {
  title: "MCP 서버",
  unavailable: "MCP 서버를 변경하려면 이 호스트에 연결하세요.",
  unsupported: "MCP 서버를 실행하려면 이 호스트를 업데이트하세요.",
  loadFailed: "MCP 서버를 불러오지 못했습니다: {{message}}",
  server: {
    section: "서버",
    enable: "MCP 서버 활성화",
    enableHint: "전용 수신 포트에서 HTTP로 Paseo 도구를 제공합니다",
    statusListening: "수신 중",
    statusStopped: "중지됨",
    statusError: "오류",
    listener: "수신 주소",
    listenerHint:
      "127.0.0.1은 이 컴퓨터만 허용합니다. 0.0.0.0은 네트워크의 다른 기기도 허용합니다.",
    listenerError: "수신을 시작하지 못했습니다: {{message}}",
    host: "주소",
    port: "포트",
    invalidPort: "1에서 65535 사이의 포트를 입력하세요.",
    saveFailed: "저장하지 못했습니다: {{message}}",
    tunnel: "터널",
    tunnelHint: "클라우드에서 실행되는 앱을 위한 공개 HTTPS 주소를 추가합니다",
    tunnelNone: "없음",
    tunnelStarting: "터널을 시작하는 중…",
    tunnelError: "터널 오류: {{message}}",
    tunnelEphemeral:
      "이 터널의 주소는 다시 시작할 때마다 바뀝니다. 이전 주소로 저장한 앱은 다시 연결해야 합니다. 계속 사용할 앱에는 고정 주소 터널이나 공개 URL을 사용하세요.",
    publicUrl: "공개 URL",
    publicUrlHint: "수신 주소로 전달하는 직접 운영하는 HTTPS 주소입니다(예: 리버스 프록시)",
    publicUrlNone: "설정 안 됨",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "지우기",
  },
  network: {
    section: "네트워크",
  },
  urls: {
    public: "공개 URL",
    tunnel: "터널",
    network: "이 네트워크",
    local: "이 컴퓨터",
    none: "URL을 받으려면 MCP 서버를 켜세요.",
    connect: "앱 연결",
    connectHint: "Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Cursor, Claude Code 연결 단계",
  },
  guides: {
    section: "설정 가이드",
    none: "설정 단계를 보려면 MCP 서버를 켜세요.",
  },
  auth: {
    section: "인증",
    oauth: "OAuth 2.1",
    oauthHint: "앱이 Paseo를 통해 로그인하고 승인을 기다립니다",
    bearerTokens: "Bearer 토큰",
    bearerTokensHint: "OAuth가 없는 스크립트와 클라이언트를 위한 정적 토큰",
    noAuthTitle: "인증이 꺼져 있습니다",
    noAuthDescription:
      "MCP URL에 연결할 수 있는 클라이언트는 로그인 없이 아래 기본 접근 권한으로 연결됩니다.",
    defaultAccess: "기본 접근 권한",
    defaultAccessNone: "없음(도구 없음)",
    defaultAccessNoneHint: "접근 수준을 선택하기 전까지 도구가 노출되지 않습니다",
    defaultAccessCustom: "사용자 지정",
  },
  access: {
    empty: "아직 연결된 앱이나 토큰이 없습니다.",
    signedIn: "로그인됨",
    token: "토큰",
    lastUsed: "마지막 사용: {{time}}",
    neverUsed: "사용한 적 없음",
    revoke: "접근 취소",
    revokeTitle: "{{label}}의 접근을 취소할까요?",
    revokeMessage: "{{label}}은(는) 즉시 접근 권한을 잃습니다. 다시 사용하려면 다시 연결하세요.",
    revokeFailed: "접근을 취소하지 못했습니다: {{message}}",
    createToken: "토큰 만들기",
    createTokenHint: "정적 Bearer 토큰을 사용하는 스크립트 및 클라이언트용",
    createCode: "승인 코드 만들기",
    createCodeHint: "가까이에 Paseo 앱이 없을 때 브라우저 페이지에서 로그인 한 번을 승인합니다",
    review: "검토",
    loadFailed: "인증 상태를 불러오지 못했습니다: {{message}}",
  },
  presets: {
    label: "접근 권한",
    read: "읽기 전용",
    orchestrate: "오케스트레이션",
    full: "전체",
    readHint: "호스트, 워크스페이스, 에이전트를 봅니다.",
    orchestrateHint: "에이전트를 시작하고 프롬프트도 보냅니다.",
    fullHint: "워크스페이스를 만들고 보관하며 일정도 관리합니다.",
  },
  approval: {
    title: "로그인 승인",
    description: "{{app}}에서 {{host}}의 Paseo 도구를 사용하려고 합니다.",
    app: "앱",
    returnsTo: "돌아갈 주소",
    codeHint: "로그인 페이지에 같은 코드가 표시될 때만 승인하세요.",
    approve: "승인",
    deny: "거부",
    failed: "로그인 요청에 응답하지 못했습니다: {{message}}",
  },
  token: {
    title: "토큰 만들기",
    name: "이름",
    namePlaceholder: "내 앱",
    create: "토큰 만들기",
    copyNow: "지금 이 토큰을 복사하세요. Paseo는 지문만 보관하므로 다시 표시할 수 없습니다.",
    failed: "토큰을 만들지 못했습니다: {{message}}",
  },
  code: {
    title: "승인 코드 만들기",
    hint: "로그인 페이지의 Enter an approval code에 코드를 입력하세요. 한 번만 사용할 수 있으며 10분 후 만료됩니다.",
    create: "코드 만들기",
    failed: "코드를 만들지 못했습니다: {{message}}",
  },
  connect: {
    title: "앱 연결",
    other: "기타 MCP 앱",
    url: "MCP URL",
    config: "설정",
    needsPublic:
      "{{app}}은(는) 인터넷을 통해 연결합니다. 먼저 터널을 선택하거나 공개 URL을 설정하세요.",
    oauthRequired: "{{app}}에는 OAuth 2.1이 필요합니다. 먼저 인증에서 OAuth 2.1을 켜세요.",
    noAuthNotice:
      "인증이 꺼져 있습니다. 이 URL에 접근할 수 있는 누구나 토큰 없이 연결할 수 있습니다.",
    steps: {
      claude:
        "Claude에서 Settings를 열고 Connectors로 이동하세요.\nAdd custom connector를 선택하고 MCP URL을 붙여넣으세요.\nConnect를 선택한 다음 Paseo에서 로그인을 승인하세요.",
      chatgpt:
        "ChatGPT의 Settings, Apps에서 developer mode를 켜세요.\n앱을 만들고 MCP URL을 붙여넣은 다음 OAuth를 선택하세요.\nPaseo에서 로그인을 승인하세요.",
      poke: "Poke에서 poke.com/integrations/new를 열고 MCP URL을 붙여넣으세요.\nAPI Key는 비워 두고 Create Integration을 선택하세요.\n연결한 뒤 Paseo에서 로그인을 승인하세요.",
      grok: "MCP URL로 원격 MCP 서버를 추가하세요.\nConnect를 선택해 OAuth로 로그인하세요.\nPaseo에서 로그인을 승인하세요.",
      openclaw:
        "아래 명령을 실행해 Paseo를 저장하세요.\nopenclaw mcp login paseo를 실행하거나 Control UI에서 Sign in을 선택하세요.\nPaseo에서 로그인을 승인하세요.",
      "claude-code":
        "아래 명령을 터미널에서 실행하세요.\nClaude Code에서 /mcp를 실행하고 paseo를 선택한 다음 로그인하세요.\nPaseo에서 로그인을 승인하세요.",
      cursor:
        "아래 설정을 ~/.cursor/mcp.json에 추가하세요.\nCursor의 MCP 설정에서 paseo에 로그인하세요.\nPaseo에서 로그인을 승인하세요.",
      other:
        "MCP URL로 원격 MCP 서버를 추가하세요. Paseo는 OAuth 2.1 로그인을 지원합니다.\nOAuth로 로그인할 수 없으면 아래에서 Bearer 토큰을 만드세요.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "아래에서 토큰을 만드세요.\nPoke에서 poke.com/integrations/new를 열고 MCP URL을 붙여넣으세요.\nAPI Key에 토큰을 붙여넣고 Create Integration을 선택하세요.",
      grok: "아래에서 토큰을 만드세요.\nMCP URL로 원격 MCP 서버를 추가하세요.\nAuthorization 헤더에 토큰을 Bearer 토큰으로 보내세요.",
      openclaw:
        "아래에서 토큰을 만드세요.\n아래 명령을 실행해 Authorization 헤더와 함께 Paseo를 저장하세요.",
      "claude-code": "아래에서 토큰을 만드세요.\n아래 명령을 터미널에서 실행하세요.",
      cursor: "아래에서 토큰을 만드세요.\n아래 설정을 ~/.cursor/mcp.json에 추가하세요.",
      other:
        "아래에서 토큰을 만드세요.\nMCP URL로 원격 MCP 서버를 추가하고 토큰을 Bearer 토큰으로 보내세요.",
    },
    noAuthSteps: {
      claude:
        "Claude에서 Settings를 열고 Connectors로 이동하세요.\nAdd custom connector를 선택하고 MCP URL을 붙여넣은 다음 Connect를 선택하세요.",
      chatgpt:
        "ChatGPT의 Settings, Apps에서 developer mode를 켜세요.\n앱을 만들고 MCP URL을 붙여넣은 다음 인증 없음을 선택하세요.",
      poke: "Poke에서 poke.com/integrations/new를 열고 MCP URL을 붙여넣으세요.\nAPI Key는 비워 두고 Create Integration을 선택하세요.",
      grok: "인증 없이 MCP URL로 원격 MCP 서버를 추가하세요.",
      openclaw: "아래 명령을 실행해 인증 없이 Paseo를 저장하세요.",
      "claude-code": "아래 명령을 터미널에서 실행하세요.",
      cursor: "아래 설정을 ~/.cursor/mcp.json에 추가하세요.",
      other: "MCP URL로 원격 MCP 서버를 추가하세요.",
    },
  },
};

const ptBR: McpServerStrings = {
  title: "Servidor MCP",
  unavailable: "Conecte-se a este host para alterar o Servidor MCP.",
  unsupported: "Atualize este host para executar o Servidor MCP.",
  loadFailed: "Não foi possível carregar o Servidor MCP: {{message}}",
  server: {
    section: "Servidor",
    enable: "Ativar Servidor MCP",
    enableHint: "Expõe as ferramentas do Paseo via HTTP em um listener dedicado",
    statusListening: "Escutando",
    statusStopped: "Parado",
    statusError: "Erro",
    listener: "Endereço de escuta",
    listenerHint:
      "127.0.0.1 aceita apenas este computador. 0.0.0.0 também aceita outros dispositivos da sua rede.",
    listenerError: "Não foi possível iniciar a escuta: {{message}}",
    host: "Endereço",
    port: "Porta",
    invalidPort: "Digite uma porta de 1 a 65535.",
    saveFailed: "Não foi possível salvar: {{message}}",
    tunnel: "Túnel",
    tunnelHint: "Adiciona um endereço HTTPS público para apps que rodam na nuvem",
    tunnelNone: "Nenhum",
    tunnelStarting: "Iniciando o túnel…",
    tunnelError: "O túnel falhou: {{message}}",
    tunnelEphemeral:
      "O endereço deste túnel muda quando ele reinicia. Apps salvos com o endereço antigo precisam se conectar de novo. Para apps que você vai manter, use um túnel com endereço fixo ou uma URL pública.",
    publicUrl: "URL pública",
    publicUrlHint:
      "Seu próprio endereço HTTPS que encaminha para o endereço de escuta, como um proxy reverso",
    publicUrlNone: "Não definida",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "Limpar",
  },
  network: {
    section: "Rede",
  },
  urls: {
    public: "URL pública",
    tunnel: "Túnel",
    network: "Esta rede",
    local: "Este computador",
    none: "Ative o Servidor MCP para obter uma URL.",
    connect: "Conectar um app",
    connectHint: "Passos para Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Cursor e Claude Code",
  },
  guides: {
    section: "Guias de configuração",
    none: "Ative o Servidor MCP para ver os passos de configuração.",
  },
  auth: {
    section: "Autenticação",
    oauth: "OAuth 2.1",
    oauthHint: "Apps fazem login pelo Paseo e aguardam sua aprovação",
    bearerTokens: "Tokens Bearer",
    bearerTokensHint: "Tokens estáticos para scripts e clientes sem OAuth",
    noAuthTitle: "A autenticação está desativada",
    noAuthDescription:
      "Clientes que alcançarem uma URL MCP se conectam sem login usando o acesso padrão abaixo.",
    defaultAccess: "Acesso padrão",
    defaultAccessNone: "Nenhum (sem ferramentas)",
    defaultAccessNoneHint: "Nenhuma ferramenta é exposta até você escolher um nível de acesso",
    defaultAccessCustom: "Personalizado",
  },
  access: {
    empty: "Nenhum app ou token ainda.",
    signedIn: "Com login",
    token: "Token",
    lastUsed: "Último uso: {{time}}",
    neverUsed: "Nunca usado",
    revoke: "Revogar",
    revokeTitle: "Revogar {{label}}?",
    revokeMessage: "{{label}} perde o acesso na hora. Para usar de novo, conecte o app novamente.",
    revokeFailed: "Não foi possível revogar: {{message}}",
    createToken: "Criar token",
    createTokenHint: "Para scripts e clientes que usam um token Bearer estático",
    createCode: "Criar código de aprovação",
    createCodeHint:
      "Aprova um login pela página dele no navegador quando nenhum app do Paseo estiver por perto",
    review: "Revisar",
    loadFailed: "Não foi possível carregar o estado de autenticação: {{message}}",
  },
  presets: {
    label: "Acesso",
    read: "Somente leitura",
    orchestrate: "Orquestrar",
    full: "Completo",
    readHint: "Vê hosts, workspaces e agentes.",
    orchestrateHint: "Também inicia agentes e envia prompts para eles.",
    fullHint: "Também cria e arquiva workspaces e gerencia agendamentos.",
  },
  approval: {
    title: "Aprovar um login",
    description: "{{app}} quer usar as ferramentas do Paseo em {{host}}.",
    app: "App",
    returnsTo: "Retorna para",
    codeHint: "Aprove apenas se a página de login mostrar o mesmo código.",
    approve: "Aprovar",
    deny: "Negar",
    failed: "Não foi possível responder ao login: {{message}}",
  },
  token: {
    title: "Criar token",
    name: "Nome",
    namePlaceholder: "Meu app",
    create: "Criar token",
    copyNow:
      "Copie este token agora. O Paseo guarda só uma impressão digital e não consegue mostrá-lo de novo.",
    failed: "Não foi possível criar o token: {{message}}",
  },
  code: {
    title: "Criar código de aprovação",
    hint: "Digite o código na página de login, em Enter an approval code. Ele funciona uma vez e expira em 10 minutos.",
    create: "Criar código",
    failed: "Não foi possível criar o código: {{message}}",
  },
  connect: {
    title: "Conectar um app",
    other: "Outro app MCP",
    url: "URL do MCP",
    config: "Configuração",
    needsPublic:
      "{{app}} se conecta pela internet. Primeiro escolha um túnel ou defina uma URL pública.",
    oauthRequired: "{{app}} requer OAuth 2.1. Ative OAuth 2.1 em Autenticação primeiro.",
    noAuthNotice:
      "A autenticação está desativada. Qualquer cliente que alcançar esta URL pode se conectar sem token.",
    steps: {
      claude:
        "No Claude, abra Settings e depois Connectors.\nEscolha Add custom connector e cole a URL do MCP.\nEscolha Connect e aprove o login no Paseo.",
      chatgpt:
        "No ChatGPT, ative o developer mode em Settings, Apps.\nCrie um app, cole a URL do MCP e escolha OAuth.\nAprove o login no Paseo.",
      poke: "No Poke, abra poke.com/integrations/new e cole a URL do MCP.\nDeixe API Key vazio e escolha Create Integration.\nConecte e aprove o login no Paseo.",
      grok: "Adicione um servidor MCP remoto com a URL do MCP.\nEscolha Connect para entrar com OAuth.\nAprove o login no Paseo.",
      openclaw:
        "Execute o comando abaixo para salvar o Paseo.\nExecute openclaw mcp login paseo ou escolha Sign in na interface de controle.\nAprove o login no Paseo.",
      "claude-code":
        "Execute o comando abaixo em um terminal.\nNo Claude Code, execute /mcp, escolha paseo e faça login.\nAprove o login no Paseo.",
      cursor:
        "Adicione a configuração abaixo em ~/.cursor/mcp.json.\nNas configurações de MCP do Cursor, faça login em paseo.\nAprove o login no Paseo.",
      other:
        "Adicione um servidor MCP remoto com a URL do MCP. O Paseo aceita login com OAuth 2.1.\nSe o app não conseguir fazer login via OAuth, crie um token Bearer abaixo.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "Crie um token abaixo.\nNo Poke, abra poke.com/integrations/new e cole a URL do MCP.\nCole o token em API Key e escolha Create Integration.",
      grok: "Crie um token abaixo.\nAdicione um servidor MCP remoto com a URL do MCP.\nEnvie o token como token Bearer no cabeçalho Authorization.",
      openclaw:
        "Crie um token abaixo.\nExecute o comando abaixo para salvar o Paseo com o cabeçalho Authorization.",
      "claude-code": "Crie um token abaixo.\nExecute o comando abaixo em um terminal.",
      cursor: "Crie um token abaixo.\nAdicione a configuração abaixo em ~/.cursor/mcp.json.",
      other:
        "Crie um token abaixo.\nAdicione um servidor MCP remoto com a URL do MCP e envie-o como token Bearer.",
    },
    noAuthSteps: {
      claude:
        "No Claude, abra Settings e depois Connectors.\nEscolha Add custom connector, cole a URL do MCP e escolha Connect.",
      chatgpt:
        "No ChatGPT, ative o developer mode em Settings, Apps.\nCrie um app, cole a URL do MCP e escolha sem autenticação.",
      poke: "No Poke, abra poke.com/integrations/new e cole a URL do MCP.\nDeixe API Key vazio e escolha Create Integration.",
      grok: "Adicione um servidor MCP remoto com a URL do MCP e sem autenticação.",
      openclaw: "Execute o comando abaixo para salvar o Paseo sem autenticação.",
      "claude-code": "Execute o comando abaixo em um terminal.",
      cursor: "Adicione a configuração abaixo em ~/.cursor/mcp.json.",
      other: "Adicione um servidor MCP remoto com a URL do MCP.",
    },
  },
};

const ru: McpServerStrings = {
  title: "MCP-сервер",
  unavailable: "Подключитесь к этому хосту, чтобы изменить настройки MCP-сервера.",
  unsupported: "Обновите этот хост, чтобы запустить MCP-сервер.",
  loadFailed: "Не удалось загрузить MCP-сервер: {{message}}",
  server: {
    section: "Сервер",
    enable: "Включить MCP-сервер",
    enableHint: "Открывает инструменты Paseo по HTTP на отдельном порту",
    statusListening: "Слушает",
    statusStopped: "Остановлен",
    statusError: "Ошибка",
    listener: "Адрес прослушивания",
    listenerHint:
      "127.0.0.1 принимает подключения только с этого компьютера. 0.0.0.0 также принимает другие устройства в вашей сети.",
    listenerError: "Не удалось запустить прослушивание: {{message}}",
    host: "Адрес",
    port: "Порт",
    invalidPort: "Введите порт от 1 до 65535.",
    saveFailed: "Не удалось сохранить: {{message}}",
    tunnel: "Туннель",
    tunnelHint: "Добавляет публичный HTTPS-адрес для приложений, работающих в облаке",
    tunnelNone: "Нет",
    tunnelStarting: "Запуск туннеля…",
    tunnelError: "Ошибка туннеля: {{message}}",
    tunnelEphemeral:
      "Адрес этого туннеля меняется при перезапуске. Приложениям, сохранённым со старым адресом, нужно подключиться заново. Для постоянных приложений используйте туннель с фиксированным адресом или публичный URL.",
    publicUrl: "Публичный URL",
    publicUrlHint:
      "Ваш собственный HTTPS-адрес, который перенаправляет на адрес прослушивания, например обратный прокси",
    publicUrlNone: "Не задан",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "Очистить",
  },
  network: {
    section: "Сеть",
  },
  urls: {
    public: "Публичный URL",
    tunnel: "Туннель",
    network: "Эта сеть",
    local: "Этот компьютер",
    none: "Включите MCP-сервер, чтобы получить URL.",
    connect: "Подключить приложение",
    connectHint: "Инструкции для Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Cursor и Claude Code",
  },
  guides: {
    section: "Инструкции по настройке",
    none: "Включите MCP-сервер, чтобы увидеть инструкции по настройке.",
  },
  auth: {
    section: "Аутентификация",
    oauth: "OAuth 2.1",
    oauthHint: "Приложения входят через Paseo и ждут вашего подтверждения",
    bearerTokens: "Bearer-токены",
    bearerTokensHint: "Статические токены для скриптов и клиентов без OAuth",
    noAuthTitle: "Аутентификация выключена",
    noAuthDescription:
      "Клиенты, у которых есть доступ к URL MCP, подключаются без входа с правами по умолчанию ниже.",
    defaultAccess: "Доступ по умолчанию",
    defaultAccessNone: "Нет (без инструментов)",
    defaultAccessNoneHint: "Инструменты скрыты, пока вы не выберете уровень доступа",
    defaultAccessCustom: "Особый",
  },
  access: {
    empty: "Приложений и токенов пока нет.",
    signedIn: "Вход выполнен",
    token: "Токен",
    lastUsed: "Последнее использование: {{time}}",
    neverUsed: "Не использовалось",
    revoke: "Отозвать",
    revokeTitle: "Отозвать доступ {{label}}?",
    revokeMessage:
      "{{label}} сразу потеряет доступ. Чтобы снова пользоваться приложением, подключите его заново.",
    revokeFailed: "Не удалось отозвать доступ: {{message}}",
    createToken: "Создать токен",
    createTokenHint: "Для скриптов и клиентов, использующих статический Bearer-токен",
    createCode: "Создать код подтверждения",
    createCodeHint:
      "Подтверждает один вход со страницы в браузере, когда приложения Paseo нет под рукой",
    review: "Проверить",
    loadFailed: "Не удалось загрузить состояние аутентификации: {{message}}",
  },
  presets: {
    label: "Доступ",
    read: "Только чтение",
    orchestrate: "Оркестрация",
    full: "Полный",
    readHint: "Видит хосты, рабочие пространства и агентов.",
    orchestrateHint: "Также запускает агентов и отправляет им промпты.",
    fullHint: "Также создаёт и архивирует рабочие пространства и управляет расписаниями.",
  },
  approval: {
    title: "Подтвердить вход",
    description: "{{app}} хочет использовать инструменты Paseo на {{host}}.",
    app: "Приложение",
    returnsTo: "Возврат на",
    codeHint: "Подтверждайте, только если на странице входа показан тот же код.",
    approve: "Подтвердить",
    deny: "Отклонить",
    failed: "Не удалось ответить на запрос входа: {{message}}",
  },
  token: {
    title: "Создать токен",
    name: "Название",
    namePlaceholder: "Моё приложение",
    create: "Создать токен",
    copyNow:
      "Скопируйте токен сейчас. Paseo хранит только его отпечаток и не сможет показать его снова.",
    failed: "Не удалось создать токен: {{message}}",
  },
  code: {
    title: "Создать код подтверждения",
    hint: "Введите код на странице входа в пункте «Enter an approval code». Он работает один раз и истекает через 10 минут.",
    create: "Создать код",
    failed: "Не удалось создать код: {{message}}",
  },
  connect: {
    title: "Подключить приложение",
    other: "Другое MCP-приложение",
    url: "URL MCP",
    config: "Настройка",
    needsPublic:
      "{{app}} подключается из интернета. Сначала выберите туннель или задайте публичный URL.",
    oauthRequired:
      "{{app}} требует OAuth 2.1. Сначала включите OAuth 2.1 в разделе «Аутентификация».",
    noAuthNotice:
      "Аутентификация выключена. Любой клиент с доступом к этому URL сможет подключиться без токена.",
    steps: {
      claude:
        "В Claude откройте «Settings», затем «Connectors».\nВыберите «Add custom connector» и вставьте URL MCP.\nВыберите «Connect», затем подтвердите вход в Paseo.",
      chatgpt:
        "В ChatGPT включите «developer mode» в разделе «Settings», «Apps».\nСоздайте приложение, вставьте URL MCP и выберите OAuth.\nПодтвердите вход в Paseo.",
      poke: "В Poke откройте poke.com/integrations/new и вставьте URL MCP.\nОставьте поле API Key пустым и выберите Create Integration.\nПодключите и подтвердите вход в Paseo.",
      grok: "Добавьте удалённый MCP-сервер с URL MCP.\nВыберите Connect для входа через OAuth.\nПодтвердите вход в Paseo.",
      openclaw:
        "Выполните команду ниже, чтобы сохранить Paseo.\nЗапустите openclaw mcp login paseo или выберите Sign in в интерфейсе управления.\nПодтвердите вход в Paseo.",
      "claude-code":
        "Выполните команду ниже в терминале.\nВ Claude Code выполните /mcp, выберите paseo и войдите.\nПодтвердите вход в Paseo.",
      cursor:
        "Добавьте настройку ниже в ~/.cursor/mcp.json.\nВ настройках MCP в Cursor войдите в paseo.\nПодтвердите вход в Paseo.",
      other:
        "Добавьте удалённый MCP-сервер с URL MCP. Paseo поддерживает вход через OAuth 2.1.\nЕсли приложение не поддерживает OAuth, создайте Bearer-токен ниже.",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "Создайте токен ниже.\nВ Poke откройте poke.com/integrations/new и вставьте URL MCP.\nВставьте токен в API Key и выберите Create Integration.",
      grok: "Создайте токен ниже.\nДобавьте удалённый MCP-сервер с URL MCP.\nПередайте токен как Bearer-токен в заголовке Authorization.",
      openclaw:
        "Создайте токен ниже.\nВыполните команду ниже, чтобы сохранить Paseo с заголовком Authorization.",
      "claude-code": "Создайте токен ниже.\nВыполните команду ниже в терминале.",
      cursor: "Создайте токен ниже.\nДобавьте настройку ниже в ~/.cursor/mcp.json.",
      other:
        "Создайте токен ниже.\nДобавьте удалённый MCP-сервер с URL MCP и передайте токен как Bearer-токен.",
    },
    noAuthSteps: {
      claude:
        "В Claude откройте «Settings», затем «Connectors».\nВыберите «Add custom connector», вставьте URL MCP и выберите «Connect».",
      chatgpt:
        "В ChatGPT включите «developer mode» в разделе «Settings», «Apps».\nСоздайте приложение, вставьте URL MCP и выберите без аутентификации.",
      poke: "В Poke откройте poke.com/integrations/new и вставьте URL MCP.\nОставьте поле API Key пустым и выберите Create Integration.",
      grok: "Добавьте удалённый MCP-сервер с URL MCP без аутентификации.",
      openclaw: "Выполните команду ниже, чтобы сохранить Paseo без аутентификации.",
      "claude-code": "Выполните команду ниже в терминале.",
      cursor: "Добавьте настройку ниже в ~/.cursor/mcp.json.",
      other: "Добавьте удалённый MCP-сервер с URL MCP.",
    },
  },
};

const zhCN: McpServerStrings = {
  title: "MCP 服务器",
  unavailable: "连接到此主机后才能更改 MCP 服务器。",
  unsupported: "更新此主机以运行 MCP 服务器。",
  loadFailed: "无法加载 MCP 服务器：{{message}}",
  server: {
    section: "服务器",
    enable: "启用 MCP 服务器",
    enableHint: "在专用监听端口通过 HTTP 提供 Paseo 工具",
    statusListening: "监听中",
    statusStopped: "已停止",
    statusError: "错误",
    listener: "监听地址",
    listenerHint: "127.0.0.1 仅接受本机连接。0.0.0.0 还接受你网络中的其他设备。",
    listenerError: "无法启动监听：{{message}}",
    host: "地址",
    port: "端口",
    invalidPort: "请输入 1 到 65535 之间的端口。",
    saveFailed: "无法保存：{{message}}",
    tunnel: "隧道",
    tunnelHint: "为在云端运行的应用添加公共 HTTPS 地址",
    tunnelNone: "无",
    tunnelStarting: "正在启动隧道…",
    tunnelError: "隧道失败：{{message}}",
    tunnelEphemeral:
      "此隧道的地址在重启后会改变。用旧地址保存的应用需要重新连接。对于长期使用的应用，请使用固定地址的隧道或公共 URL。",
    publicUrl: "公共 URL",
    publicUrlHint: "你自己的 HTTPS 地址，转发到监听地址，例如反向代理",
    publicUrlNone: "未设置",
    publicUrlPlaceholder: "https://mcp.example.com",
    clear: "清除",
  },
  network: {
    section: "网络",
  },
  urls: {
    public: "公共 URL",
    tunnel: "隧道",
    network: "此网络",
    local: "本机",
    none: "开启 MCP 服务器以获取 URL。",
    connect: "连接应用",
    connectHint: "Claude、ChatGPT、Poke、Grok Bot、OpenClaw、Cursor 和 Claude Code 的步骤",
  },
  guides: {
    section: "设置指南",
    none: "开启 MCP 服务器以查看设置步骤。",
  },
  auth: {
    section: "身份验证",
    oauth: "OAuth 2.1",
    oauthHint: "应用通过 Paseo 登录并等待你的批准",
    bearerTokens: "Bearer 令牌",
    bearerTokensHint: "供脚本和不支持 OAuth 的客户端使用的静态令牌",
    noAuthTitle: "身份验证已关闭",
    noAuthDescription: "能够访问 MCP URL 的客户端无需登录，将使用下方的默认访问权限。",
    defaultAccess: "默认访问权限",
    defaultAccessNone: "无（无工具）",
    defaultAccessNoneHint: "在选择访问级别之前不会公开任何工具",
    defaultAccessCustom: "自定义",
  },
  access: {
    empty: "还没有已连接的应用或令牌。",
    signedIn: "已登录",
    token: "令牌",
    lastUsed: "上次使用：{{time}}",
    neverUsed: "从未使用",
    revoke: "撤销",
    revokeTitle: "撤销 {{label}}？",
    revokeMessage: "{{label}} 将立即失去访问权限。如需再次使用，请重新连接。",
    revokeFailed: "无法撤销：{{message}}",
    createToken: "创建令牌",
    createTokenHint: "适用于使用静态 Bearer 令牌的脚本和客户端",
    createCode: "创建批准码",
    createCodeHint: "身边没有 Paseo 应用时，可在登录的浏览器页面上批准一次登录",
    review: "查看",
    loadFailed: "无法加载身份验证状态：{{message}}",
  },
  presets: {
    label: "访问权限",
    read: "只读",
    orchestrate: "编排",
    full: "完全",
    readHint: "可查看主机、工作区和智能体。",
    orchestrateHint: "还可以启动智能体并向其发送提示词。",
    fullHint: "还可以创建和归档工作区，并管理计划任务。",
  },
  approval: {
    title: "批准登录",
    description: "{{app}} 想在 {{host}} 上使用 Paseo 工具。",
    app: "应用",
    returnsTo: "返回至",
    codeHint: "仅在登录页面显示相同代码时批准。",
    approve: "批准",
    deny: "拒绝",
    failed: "无法响应登录请求：{{message}}",
  },
  token: {
    title: "创建令牌",
    name: "名称",
    namePlaceholder: "我的应用",
    create: "创建令牌",
    copyNow: "请立即复制此令牌。Paseo 只保留其指纹，无法再次显示。",
    failed: "无法创建令牌：{{message}}",
  },
  code: {
    title: "创建批准码",
    hint: "在登录页面的 Enter an approval code 中输入此代码。它只能使用一次，10 分钟后过期。",
    create: "创建代码",
    failed: "无法创建代码：{{message}}",
  },
  connect: {
    title: "连接应用",
    other: "其他 MCP 应用",
    url: "MCP URL",
    config: "配置",
    needsPublic: "{{app}} 通过互联网连接。请先选择隧道或设置公共 URL。",
    oauthRequired: "{{app}} 需要 OAuth 2.1。请先在身份验证中开启 OAuth 2.1。",
    noAuthNotice: "身份验证已关闭。任何能访问此 URL 的客户端都无需令牌即可连接。",
    steps: {
      claude:
        "在 Claude 中，打开 Settings，然后打开 Connectors。\n选择 Add custom connector 并粘贴 MCP URL。\n选择 Connect，然后在 Paseo 中批准登录。",
      chatgpt:
        "在 ChatGPT 的 Settings、Apps 中开启 developer mode。\n创建应用，粘贴 MCP URL 并选择 OAuth。\n在 Paseo 中批准登录。",
      poke: "在 Poke 中打开 poke.com/integrations/new 并粘贴 MCP URL。\n将 API Key 留空并选择 Create Integration。\n连接并在 Paseo 中批准登录。",
      grok: "使用 MCP URL 添加远程 MCP 服务器。\n选择 Connect 以通过 OAuth 登录。\n在 Paseo 中批准登录。",
      openclaw:
        "运行下方命令保存 Paseo。\n运行 openclaw mcp login paseo，或在控制界面中选择 Sign in。\n在 Paseo 中批准登录。",
      "claude-code":
        "在终端中运行下方命令。\n在 Claude Code 中运行 /mcp，选择 paseo 并登录。\n在 Paseo 中批准登录。",
      cursor:
        "将下方配置添加到 ~/.cursor/mcp.json。\n在 Cursor 的 MCP 设置中登录 paseo。\n在 Paseo 中批准登录。",
      other:
        "使用 MCP URL 添加远程 MCP 服务器。Paseo 支持 OAuth 2.1 登录。\n如果应用不支持 OAuth 登录，请在下方创建 Bearer 令牌。",
    },
    tokenSteps: {
      claude: "",
      chatgpt: "",
      poke: "在下方创建令牌。\n在 Poke 中打开 poke.com/integrations/new 并粘贴 MCP URL。\n将令牌粘贴到 API Key 中并选择 Create Integration。",
      grok: "在下方创建令牌。\n使用 MCP URL 添加远程 MCP 服务器。\n在 Authorization 请求头中以 Bearer 令牌发送此令牌。",
      openclaw: "在下方创建令牌。\n运行下方命令以携带 Authorization 请求头保存 Paseo。",
      "claude-code": "在下方创建令牌。\n在终端中运行下方命令。",
      cursor: "在下方创建令牌。\n将下方配置添加到 ~/.cursor/mcp.json。",
      other: "在下方创建令牌。\n使用 MCP URL 添加远程 MCP 服务器，并以 Bearer 令牌发送此令牌。",
    },
    noAuthSteps: {
      claude:
        "在 Claude 中，打开 Settings，然后打开 Connectors。\n选择 Add custom connector，粘贴 MCP URL 并选择 Connect。",
      chatgpt:
        "在 ChatGPT 的 Settings、Apps 中开启 developer mode。\n创建应用，粘贴 MCP URL 并选择无身份验证。",
      poke: "在 Poke 中打开 poke.com/integrations/new 并粘贴 MCP URL。\n将 API Key 留空并选择 Create Integration。",
      grok: "使用 MCP URL 添加无身份验证的远程 MCP 服务器。",
      openclaw: "运行下方命令保存无身份验证的 Paseo。",
      "claude-code": "在终端中运行下方命令。",
      cursor: "将下方配置添加到 ~/.cursor/mcp.json。",
      other: "使用 MCP URL 添加远程 MCP 服务器。",
    },
  },
};

export const mcpServer: Record<
  "en" | "ar" | "es" | "fr" | "ja" | "ko" | "pt-BR" | "ru" | "zh-CN",
  McpServerStrings
> = {
  en,
  ar,
  es,
  fr,
  ja,
  ko,
  "pt-BR": ptBR,
  ru,
  "zh-CN": zhCN,
};
