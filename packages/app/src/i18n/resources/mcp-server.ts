/** Settings → MCP Server, the "Connect an app" sheet, and the sign-in approval prompt. */
const en = {
  title: "MCP Server",
  unavailable: "Connect to this host to change MCP Server.",
  unsupported: "Update this host to run the MCP Server.",
  loadFailed: "Could not load MCP Server: {{message}}",
  server: {
    section: "Server",
    enable: "Enable MCP Server",
    enableHint: "Serve Paseo tools over HTTP at /mcp on this host",
    statusListening: "Listening",
    statusStopped: "Stopped",
    saveFailed: "Could not save: {{message}}",
  },
  urls: {
    section: "URLs",
    network: "This network",
    local: "This computer",
    none: "Turn on MCP Server to get a URL",
    tunnel: "Tunnel",
    tunnelHint: "A public HTTPS URL for clients in the cloud",
    tunnelAdd: "Add tunnel",
    tunnelRequiresAuth: "Turn on Bearer tokens or OAuth to use a tunnel",
    tunnelConnecting: "Connecting...",
    tunnelReconnecting: "Reconnecting...",
    tunnelOpensWhenOn: "{{provider}} · Opens when MCP Server is on",
    tunnelEphemeral: "{{provider}} · Changes when it restarts",
    tunnelFailed: "Could not open the tunnel",
    tunnelStop: "Stop tunnel",
    tunnelActions: "Tunnel actions",
    customUrl: "Custom URL",
    customUrlHint: "Your own HTTPS address that forwards to this host, such as a reverse proxy",
    customUrlAdd: "Add custom URL",
    customUrlEdit: "Edit",
    customUrlRemove: "Remove",
    customUrlActions: "Custom URL actions",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "Setup guides",
    none: "Turn on MCP Server to view setup steps",
    connect: "Connect a client",
    connectHint: "Steps for Claude, ChatGPT, Claude Code, Codex, Cursor, and more",
  },
  auth: {
    section: "Authentication",
    bearerTokens: "Bearer tokens",
    bearerTokensHint: "For clients you give a token, such as Claude Code, Codex, and Cursor",
    oauth: "OAuth",
    oauthHint: "For clients that sign in, such as Claude and ChatGPT",
    oauthActions: "OAuth actions",
    lastWayInHint:
      "Required while a tunnel is set. Turn on the other one or stop the tunnel first.",
    noAuthTitle: "Bearer tokens and OAuth are off",
    noAuthDescription:
      "Every client that can reach an MCP URL gets the default access below. The tokens and sign-ins listed here apply again when you turn either back on.",
    defaultAccess: "Default access",
    defaultAccessNone: "None (no tools)",
    defaultAccessNoneHint: "No tools are exposed until you choose an access level",
    defaultAccessCustom: "Custom",
  },
  access: {
    empty: "No tokens or sign-ins yet.",
    lastUsed: "Last used {{time}}",
    neverUsed: "Never used",
    revoke: "Revoke",
    revokeTitle: "Revoke {{label}}?",
    revokeMessage:
      "This revokes the credential for {{label}} immediately. If Bearer tokens and OAuth are both off, default access still applies.",
    revokeFailed: "Could not revoke: {{message}}",
    createToken: "Create token",
    createTokenHint: "For one app or script, with its own access",
    signedIn: "Signed in",
    createCode: "Create approval code",
    createCodeHint: "Approves one sign-in on its browser page",
    waiting: "Waiting for approval",
    waitingHint: "Returns to {{host}} · Code {{code}}",
    review: "Review",
    loadFailed: "Could not load tokens and sign-ins: {{message}}",
  },
  presets: {
    label: "Access",
    read: "Read-only",
    orchestrate: "Orchestrate",
    full: "Full",
    readHint: "Sees hosts, workspaces, agents, and terminal output",
    orchestrateHint:
      "Runs and prompts agents, answers permission requests, runs scripts, controls terminals",
    fullHint: "Orchestrate plus workspace creation, archiving, and schedule management",
  },
  token: {
    title: "Create token",
    name: "Name",
    namePlaceholder: "My app",
    create: "Create token",
    copyNow: "Copy this token now. Paseo keeps only a fingerprint and cannot show it again.",
    failed: "Could not create the token: {{message}}",
  },
  approval: {
    title: "Approve a sign-in",
    description: "{{app}} wants to use Paseo tools on {{host}}.",
    returnsTo: "Returns to",
    codeHint: "Approve only if the sign-in page shows the same code.",
    approve: "Approve",
    deny: "Deny",
    failed: "Could not answer the sign-in: {{message}}",
  },
  code: {
    title: "Create approval code",
    hint: "Enter the code on the sign-in page under Enter an approval code. It works once and expires in 10 minutes.",
    create: "Create code",
    failed: "Could not create the code: {{message}}",
  },
  connect: {
    title: "Connect a client",
    other: "Other MCP client",
    url: "MCP URL",
    config: "Setup",
    noAuthNotice:
      "Bearer tokens and OAuth are off. Anyone who can reach this URL gets the default access.",
    message: "Message",
    open: "Open {{app}}",
    docs: "{{app}} MCP docs",
    needsPublic: "{{app}} connects from the internet. Add a tunnel or a custom URL first.",
    needsSignIn: "{{app}} cannot send a token. Turn on OAuth first.",
    needsHostUpdate: "Update this host so {{app}} can sign in.",
    tokenSteps: {
      hermes:
        "Create a token below.\nAdd the setup below to ~/.hermes/config.yaml.\nIn Hermes, run /reload mcp or start a new session.",
      openclaw: "Create a token below.\nRun the command below to save Paseo with the token.",
      "claude-code": "Create a token below.\nRun the command below in a terminal.",
      codex:
        "Create a token below.\nRun the commands below in a terminal.\nCodex reads the token from PASEO_MCP_TOKEN when it starts, so set that variable in your shell profile too.",
      cursor: "Create a token below.\nAdd the setup below to ~/.cursor/mcp.json.",
      other:
        "Create a token below.\nAdd a remote MCP server with the MCP URL, and send the token in the Authorization header as Bearer <token>.",
    },
    signInSteps: {
      hermes:
        "Add the setup below to ~/.hermes/config.yaml.\nRun hermes mcp login paseo in a terminal, then approve the sign-in in Paseo.\nIn Hermes, run /reload mcp or start a new session.",
      claude: "Choose Open Claude, then Add.\nChoose Connect, then approve the sign-in in Paseo.",
      chatgpt:
        "Copy the MCP URL, then choose Open ChatGPT.\nChoose +, then Add custom MCP server. Paste the URL and choose OAuth.\nCreate it as a plugin, install it, then approve the sign-in in Paseo.",
      poke: "Choose Open Poke, then add the integration.\nApprove the sign-in in Paseo.",
      grok: "Copy the message, then choose Open Grok Bot.\nSend the message to any of your Grok Bots, then approve the sign-in in Paseo.\nAll your Grok Bots share the connection.",
      "claude-code":
        "Run the command below in a terminal.\nIn Claude Code, run /mcp, choose paseo, and sign in.\nApprove the sign-in in Paseo.",
      cursor:
        "Add the setup below to ~/.cursor/mcp.json.\nIn Cursor's MCP settings, sign in to paseo.\nApprove the sign-in in Paseo.",
      openclaw:
        "Run the commands where OpenClaw runs.\nApprove the sign-in in Paseo when the login opens.",
      codex:
        "Run the commands below in a terminal.\nThe login command opens a browser. Sign in there, then approve the sign-in in Paseo.",
      other:
        "Add a remote MCP server with the MCP URL.\nSign in when the app asks, then approve the sign-in in Paseo.",
    },
    noAuthSteps: {
      hermes:
        "Add the setup below to ~/.hermes/config.yaml.\nIn Hermes, run /reload mcp or start a new session.",
      openclaw: "Run the command below to save Paseo.",
      "claude-code": "Run the command below in a terminal.",
      codex: "Run the command below in a terminal.",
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
    enableHint: "إتاحة أدوات Paseo عبر HTTP على المسار /mcp في هذا المضيف",
    statusListening: "يستمع",
    statusStopped: "متوقف",
    saveFailed: "تعذّر الحفظ: {{message}}",
  },
  urls: {
    section: "عناوين URL",
    network: "هذه الشبكة",
    local: "هذا الكمبيوتر",
    none: "شغّل خادم MCP للحصول على عنوان URL",
    tunnel: "النفق",
    tunnelHint: "عنوان HTTPS عام للعملاء في السحابة",
    tunnelAdd: "إضافة نفق",
    tunnelRequiresAuth: "فعّل رموز Bearer أو OAuth لاستخدام نفق",
    tunnelConnecting: "جارٍ الاتصال...",
    tunnelReconnecting: "جارٍ إعادة الاتصال...",
    tunnelOpensWhenOn: "{{provider}} · يفتح عند تشغيل خادم MCP",
    tunnelEphemeral: "{{provider}} · يتغيّر عند إعادة تشغيله",
    tunnelFailed: "تعذّر فتح النفق",
    tunnelStop: "إيقاف النفق",
    tunnelActions: "إجراءات النفق",
    customUrl: "عنوان URL مخصّص",
    customUrlHint: "عنوان HTTPS خاص بك يعيد التوجيه إلى هذا المضيف، مثل وكيل عكسي",
    customUrlAdd: "إضافة عنوان URL مخصّص",
    customUrlEdit: "تعديل",
    customUrlRemove: "إزالة",
    customUrlActions: "إجراءات عنوان URL المخصّص",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "أدلة الإعداد",
    none: "شغّل خادم MCP لعرض خطوات الإعداد",
    connect: "ربط عميل",
    connectHint: "خطوات لـ Claude وChatGPT وClaude Code وCodex وCursor وغيرها",
  },
  auth: {
    section: "المصادقة",
    bearerTokens: "رموز Bearer",
    bearerTokensHint: "للعملاء الذين تعطيهم رمز وصول، مثل Claude Code وCodex وCursor",
    oauth: "OAuth",
    oauthHint: "للعملاء الذين يسجّلون الدخول، مثل Claude وChatGPT",
    oauthActions: "إجراءات OAuth",
    lastWayInHint: "مطلوب ما دام النفق مُعدًّا. فعّل الخيار الآخر أو أوقف النفق أولًا.",
    noAuthTitle: "رموز Bearer وOAuth متوقفة",
    noAuthDescription:
      "كل عميل يمكنه الوصول إلى عنوان URL لـ MCP يحصل على صلاحية الوصول الافتراضية أدناه. تُطبَّق رموز الوصول وعمليات تسجيل الدخول المدرجة هنا من جديد عند تفعيل أيٍّ منهما.",
    defaultAccess: "الوصول الافتراضي",
    defaultAccessNone: "لا شيء (بدون أدوات)",
    defaultAccessNoneHint: "لا تظهر أي أدوات حتى تختار مستوى الوصول",
    defaultAccessCustom: "مخصّص",
  },
  access: {
    empty: "لا توجد رموز وصول أو عمليات تسجيل دخول بعد.",
    lastUsed: "آخر استخدام: {{time}}",
    neverUsed: "لم يُستخدم بعد",
    revoke: "إلغاء الوصول",
    revokeTitle: "إلغاء وصول {{label}}؟",
    revokeMessage:
      "تُلغى بيانات اعتماد {{label}} فورًا. عند تعطيل رموز Bearer وOAuth معًا، يظل الوصول الافتراضي ساريًا.",
    revokeFailed: "تعذّر إلغاء الوصول: {{message}}",
    createToken: "إنشاء رمز وصول",
    createTokenHint: "لتطبيق أو سكربت واحد، بصلاحياته الخاصة",
    signedIn: "مسجّل الدخول",
    createCode: "إنشاء رمز موافقة",
    createCodeHint: "يوافق على تسجيل دخول واحد من صفحته في المتصفح",
    waiting: "بانتظار الموافقة",
    waitingHint: "يعود إلى {{host}} · الرمز {{code}}",
    review: "مراجعة",
    loadFailed: "تعذّر تحميل رموز الوصول وعمليات تسجيل الدخول: {{message}}",
  },
  presets: {
    label: "الوصول",
    read: "قراءة فقط",
    orchestrate: "التنسيق",
    full: "كامل",
    readHint: "يرى المضيفين ومساحات العمل والوكلاء ومخرجات الطرفيات",
    orchestrateHint:
      "يضيف تشغيل الوكلاء وتوجيههم والرد على طلبات الأذونات وتشغيل البرامج النصية والتحكم بالطرفيات",
    fullHint: "يشمل صلاحيات التنسيق وإنشاء مساحات العمل وأرشفتها وإدارة الجداول الزمنية",
  },
  token: {
    title: "إنشاء رمز وصول",
    name: "الاسم",
    namePlaceholder: "تطبيقي",
    create: "إنشاء رمز الوصول",
    copyNow: "انسخ رمز الوصول هذا الآن. يحتفظ Paseo ببصمته فقط ولا يمكنه عرضه مرة أخرى.",
    failed: "تعذّر إنشاء رمز الوصول: {{message}}",
  },
  approval: {
    title: "الموافقة على تسجيل الدخول",
    description: "يريد {{app}} استخدام أدوات Paseo على {{host}}.",
    returnsTo: "يعود إلى",
    codeHint: "وافق فقط إذا كانت صفحة تسجيل الدخول تعرض الرمز نفسه.",
    approve: "موافقة",
    deny: "رفض",
    failed: "تعذّر الرد على تسجيل الدخول: {{message}}",
  },
  code: {
    title: "إنشاء رمز موافقة",
    hint: "أدخل الرمز في صفحة تسجيل الدخول ضمن Enter an approval code. يعمل مرة واحدة وتنتهي صلاحيته خلال 10 دقائق.",
    create: "إنشاء الرمز",
    failed: "تعذّر إنشاء الرمز: {{message}}",
  },
  connect: {
    title: "ربط عميل",
    other: "عميل MCP آخر",
    url: "عنوان URL لـ MCP",
    config: "الإعداد",
    noAuthNotice:
      "رموز Bearer وOAuth متوقفة. يحصل كل من يمكنه الوصول إلى هذا العنوان على صلاحية الوصول الافتراضية.",
    message: "الرسالة",
    open: "افتح {{app}}",
    docs: "وثائق MCP في {{app}}",
    needsPublic: "يتصل {{app}} من الإنترنت. أضف نفقًا أو عنوان URL مخصّصًا أولًا.",
    needsSignIn: "لا يستطيع {{app}} إرسال رمز وصول. فعّل OAuth أولًا.",
    needsHostUpdate: "حدّث هذا المضيف ليتمكن {{app}} من تسجيل الدخول.",
    tokenSteps: {
      hermes:
        "أنشئ رمز وصول أدناه.\nأضف الإعداد أدناه إلى ~/.hermes/config.yaml.\nفي Hermes، شغّل /reload mcp أو ابدأ جلسة جديدة.",
      openclaw: "أنشئ رمز وصول أدناه.\nشغّل الأمر أدناه لحفظ Paseo مع الرمز.",
      "claude-code": "أنشئ رمز وصول أدناه.\nشغّل الأمر أدناه في الطرفية.",
      codex:
        "أنشئ رمز وصول أدناه.\nشغّل الأوامر أدناه في الطرفية.\nيقرأ Codex الرمز من PASEO_MCP_TOKEN عند بدء تشغيله، لذا اضبط هذا المتغير في ملف إعدادات الصدفة أيضًا.",
      cursor: "أنشئ رمز وصول أدناه.\nأضف الإعداد أدناه إلى ~/.cursor/mcp.json.",
      other:
        "أنشئ رمز وصول أدناه.\nأضف خادم MCP بعيدًا باستخدام عنوان MCP، وأرسل الرمز في ترويسة Authorization بالشكل Bearer <token>.",
    },
    signInSteps: {
      hermes:
        "أضف الإعداد أدناه إلى ~/.hermes/config.yaml.\nشغّل hermes mcp login paseo في الطرفية، ثم وافق على تسجيل الدخول في Paseo.\nفي Hermes، شغّل /reload mcp أو ابدأ جلسة جديدة.",
      claude: "اختر «افتح Claude»، ثم Add.\nاختر Connect، ثم وافق على تسجيل الدخول في Paseo.",
      chatgpt:
        "انسخ عنوان URL لـ MCP، ثم اختر «افتح ChatGPT».\nاختر +، ثم Add custom MCP server. الصق عنوان URL واختر OAuth.\nأنشئه كإضافة وثبّته، ثم وافق على تسجيل الدخول في Paseo.",
      poke: "اختر «افتح Poke»، ثم أضف التكامل.\nوافق على تسجيل الدخول في Paseo.",
      grok: "انسخ الرسالة، ثم اختر «افتح Grok Bot».\nأرسل الرسالة إلى أي من Grok Bots لديك، ثم وافق على تسجيل الدخول في Paseo.\nتتشارك كل Grok Bots لديك هذا الاتصال.",
      "claude-code":
        "شغّل الأمر أدناه في الطرفية.\nفي Claude Code، شغّل /mcp، واختر paseo، وسجّل الدخول.\nوافق على تسجيل الدخول في Paseo.",
      cursor:
        "أضف الإعداد أدناه إلى ~/.cursor/mcp.json.\nفي إعدادات MCP في Cursor، سجّل الدخول إلى paseo.\nوافق على تسجيل الدخول في Paseo.",
      openclaw:
        "شغّل الأوامر حيث يعمل OpenClaw.\nوافق على تسجيل الدخول في Paseo عندما تُفتح صفحة الدخول.",
      codex:
        "شغّل الأوامر أدناه في الطرفية.\nيفتح أمر login متصفحًا. سجّل الدخول هناك، ثم وافق على تسجيل الدخول في Paseo.",
      other:
        "أضف خادم MCP بعيدًا باستخدام عنوان URL لـ MCP.\nسجّل الدخول عندما يطلب التطبيق ذلك، ثم وافق على تسجيل الدخول في Paseo.",
    },
    noAuthSteps: {
      hermes:
        "أضف الإعداد أدناه إلى ~/.hermes/config.yaml.\nفي Hermes، شغّل /reload mcp أو ابدأ جلسة جديدة.",
      openclaw: "شغّل الأمر أدناه لحفظ Paseo.",
      "claude-code": "شغّل الأمر أدناه في الطرفية.",
      codex: "شغّل الأمر أدناه في الطرفية.",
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
    enableHint: "Sirve las herramientas de Paseo por HTTP en /mcp en este host",
    statusListening: "Escuchando",
    statusStopped: "Detenido",
    saveFailed: "No se pudo guardar: {{message}}",
  },
  urls: {
    section: "URLs",
    network: "Esta red",
    local: "Este equipo",
    none: "Activa el Servidor MCP para obtener una URL",
    tunnel: "Túnel",
    tunnelHint: "Una URL HTTPS pública para clientes en la nube",
    tunnelAdd: "Añadir túnel",
    tunnelRequiresAuth: "Activa Tokens Bearer u OAuth para usar un túnel",
    tunnelConnecting: "Conectando...",
    tunnelReconnecting: "Reconectando...",
    tunnelOpensWhenOn: "{{provider}} · Se abre al activar el Servidor MCP",
    tunnelEphemeral: "{{provider}} · Cambia al reiniciarse",
    tunnelFailed: "No se pudo abrir el túnel",
    tunnelStop: "Detener túnel",
    tunnelActions: "Acciones del túnel",
    customUrl: "URL personalizada",
    customUrlHint: "Tu propia dirección HTTPS que reenvía a este host, como un proxy inverso",
    customUrlAdd: "Añadir URL personalizada",
    customUrlEdit: "Editar",
    customUrlRemove: "Quitar",
    customUrlActions: "Acciones de la URL personalizada",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "Guías de configuración",
    none: "Activa el Servidor MCP para ver los pasos de configuración",
    connect: "Conectar un cliente",
    connectHint: "Pasos para Claude, ChatGPT, Claude Code, Codex, Cursor y más",
  },
  auth: {
    section: "Autenticación",
    bearerTokens: "Tokens Bearer",
    bearerTokensHint: "Para clientes a los que das un token, como Claude Code, Codex y Cursor",
    oauth: "OAuth",
    oauthHint: "Para clientes que inician sesión, como Claude y ChatGPT",
    oauthActions: "Acciones de OAuth",
    lastWayInHint:
      "Obligatorio mientras haya un túnel. Activa la otra opción o detén el túnel primero.",
    noAuthTitle: "Los tokens Bearer y OAuth están desactivados",
    noAuthDescription:
      "Cualquier cliente que pueda llegar a una URL de MCP obtiene el acceso predeterminado de abajo. Los tokens y los inicios de sesión de esta lista vuelven a aplicarse cuando activas cualquiera de los dos.",
    defaultAccess: "Acceso predeterminado",
    defaultAccessNone: "Ninguno (sin herramientas)",
    defaultAccessNoneHint: "No se exponen herramientas hasta que elijas un nivel de acceso",
    defaultAccessCustom: "Personalizado",
  },
  access: {
    empty: "Aún no hay tokens ni inicios de sesión.",
    lastUsed: "Último uso: {{time}}",
    neverUsed: "Nunca usada",
    revoke: "Revocar",
    revokeTitle: "¿Revocar {{label}}?",
    revokeMessage:
      "La credencial de {{label}} se revoca de inmediato. Si los tokens Bearer y OAuth están desactivados, se sigue aplicando el acceso predeterminado.",
    revokeFailed: "No se pudo revocar: {{message}}",
    createToken: "Crear token",
    createTokenHint: "Para una app o script, con su propio acceso",
    signedIn: "Sesión iniciada",
    createCode: "Crear código de aprobación",
    createCodeHint: "Aprueba un inicio de sesión desde su página del navegador",
    waiting: "Esperando aprobación",
    waitingHint: "Vuelve a {{host}} · Código {{code}}",
    review: "Revisar",
    loadFailed: "No se pudieron cargar los tokens ni los inicios de sesión: {{message}}",
  },
  presets: {
    label: "Acceso",
    read: "Solo lectura",
    orchestrate: "Orquestar",
    full: "Completo",
    readHint: "Ve hosts, workspaces, agentes y la salida de las terminales",
    orchestrateHint:
      "También inicia agentes, envía prompts, decide permisos, ejecuta scripts y controla terminales",
    fullHint:
      "Incluye «Orquestar» y permite crear y archivar workspaces y gestionar programaciones",
  },
  token: {
    title: "Crear token",
    name: "Nombre",
    namePlaceholder: "Mi app",
    create: "Crear token",
    copyNow: "Copia este token ahora. Paseo solo guarda una huella y no puede volver a mostrarlo.",
    failed: "No se pudo crear el token: {{message}}",
  },
  approval: {
    title: "Aprobar un inicio de sesión",
    description: "{{app}} quiere usar las herramientas de Paseo en {{host}}.",
    returnsTo: "Vuelve a",
    codeHint: "Aprueba solo si la página de inicio de sesión muestra el mismo código.",
    approve: "Aprobar",
    deny: "Denegar",
    failed: "No se pudo responder al inicio de sesión: {{message}}",
  },
  code: {
    title: "Crear código de aprobación",
    hint: "Introduce el código en la página de inicio de sesión, en Enter an approval code. Funciona una sola vez y caduca en 10 minutos.",
    create: "Crear código",
    failed: "No se pudo crear el código: {{message}}",
  },
  connect: {
    title: "Conectar un cliente",
    other: "Otro cliente MCP",
    url: "URL de MCP",
    config: "Configuración",
    noAuthNotice:
      "Los tokens Bearer y OAuth están desactivados. Cualquiera que llegue a esta URL obtiene el acceso predeterminado.",
    message: "Mensaje",
    open: "Abrir {{app}}",
    docs: "Documentación de MCP de {{app}}",
    needsPublic:
      "{{app}} se conecta desde internet. Añade primero un túnel o una URL personalizada.",
    needsSignIn: "{{app}} no puede enviar un token. Activa OAuth primero.",
    needsHostUpdate: "Actualiza este host para que {{app}} pueda iniciar sesión.",
    tokenSteps: {
      hermes:
        "Crea un token abajo.\nAñade la configuración de abajo a ~/.hermes/config.yaml.\nEn Hermes, ejecuta /reload mcp o inicia una sesión nueva.",
      openclaw:
        "Crea un token abajo.\nEjecuta el comando de abajo para guardar Paseo con el token.",
      "claude-code": "Crea un token abajo.\nEjecuta el comando de abajo en una terminal.",
      codex:
        "Crea un token abajo.\nEjecuta los comandos de abajo en una terminal.\nCodex lee el token de PASEO_MCP_TOKEN al iniciarse, así que define esa variable también en el perfil de tu shell.",
      cursor: "Crea un token abajo.\nAñade la configuración de abajo a ~/.cursor/mcp.json.",
      other:
        "Crea un token abajo.\nAñade un servidor MCP remoto con la URL de MCP y envía el token en el encabezado Authorization como Bearer <token>.",
    },
    signInSteps: {
      hermes:
        "Añade la configuración de abajo a ~/.hermes/config.yaml.\nEjecuta hermes mcp login paseo en una terminal y aprueba el inicio de sesión en Paseo.\nEn Hermes, ejecuta /reload mcp o inicia una sesión nueva.",
      claude:
        "Elige Abrir Claude y luego Add.\nElige Connect y aprueba el inicio de sesión en Paseo.",
      chatgpt:
        "Copia la URL de MCP y elige Abrir ChatGPT.\nElige + y luego Add custom MCP server. Pega la URL y elige OAuth.\nCréalo como plugin, instálalo y aprueba el inicio de sesión en Paseo.",
      poke: "Elige Abrir Poke y añade la integración.\nAprueba el inicio de sesión en Paseo.",
      grok: "Copia el mensaje y elige Abrir Grok Bot.\nEnvía el mensaje a cualquiera de tus Grok Bots y aprueba el inicio de sesión en Paseo.\nTodos tus Grok Bots comparten la conexión.",
      "claude-code":
        "Ejecuta el comando de abajo en una terminal.\nEn Claude Code, ejecuta /mcp, elige paseo e inicia sesión.\nAprueba el inicio de sesión en Paseo.",
      cursor:
        "Añade la configuración de abajo a ~/.cursor/mcp.json.\nEn los ajustes de MCP de Cursor, inicia sesión en paseo.\nAprueba el inicio de sesión en Paseo.",
      openclaw:
        "Ejecuta los comandos donde se ejecuta OpenClaw.\nAprueba el inicio de sesión en Paseo cuando se abra el login.",
      codex:
        "Ejecuta los comandos de abajo en una terminal.\nEl comando login abre un navegador. Inicia sesión allí y aprueba el inicio de sesión en Paseo.",
      other:
        "Añade un servidor MCP remoto con la URL de MCP.\nInicia sesión cuando la app lo pida y aprueba el inicio de sesión en Paseo.",
    },
    noAuthSteps: {
      hermes:
        "Añade la configuración de abajo a ~/.hermes/config.yaml.\nEn Hermes, ejecuta /reload mcp o inicia una sesión nueva.",
      openclaw: "Ejecuta el comando de abajo para guardar Paseo.",
      "claude-code": "Ejecuta el comando de abajo en una terminal.",
      codex: "Ejecuta el comando de abajo en una terminal.",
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
    enableHint: "Expose les outils Paseo en HTTP sur /mcp sur cet hôte",
    statusListening: "À l’écoute",
    statusStopped: "Arrêté",
    saveFailed: "Impossible d’enregistrer : {{message}}",
  },
  urls: {
    section: "URL",
    network: "Ce réseau",
    local: "Cet ordinateur",
    none: "Activez le Serveur MCP pour obtenir une URL",
    tunnel: "Tunnel",
    tunnelHint: "Une URL HTTPS publique pour les clients dans le cloud",
    tunnelAdd: "Ajouter un tunnel",
    tunnelRequiresAuth: "Activez les jetons Bearer ou OAuth pour utiliser un tunnel",
    tunnelConnecting: "Connexion...",
    tunnelReconnecting: "Reconnexion...",
    tunnelOpensWhenOn: "{{provider}} · S’ouvre quand le Serveur MCP est activé",
    tunnelEphemeral: "{{provider}} · Change à chaque redémarrage",
    tunnelFailed: "Impossible d'ouvrir le tunnel",
    tunnelStop: "Arrêter le tunnel",
    tunnelActions: "Actions du tunnel",
    customUrl: "URL personnalisée",
    customUrlHint: "Votre propre adresse HTTPS qui redirige vers cet hôte, comme un reverse proxy",
    customUrlAdd: "Ajouter une URL personnalisée",
    customUrlEdit: "Modifier",
    customUrlRemove: "Retirer",
    customUrlActions: "Actions de l’URL personnalisée",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "Guides de configuration",
    none: "Activez le Serveur MCP pour voir les étapes de configuration",
    connect: "Connecter un client",
    connectHint: "Étapes pour Claude, ChatGPT, Claude Code, Codex, Cursor et plus",
  },
  auth: {
    section: "Authentification",
    bearerTokens: "Jetons Bearer",
    bearerTokensHint:
      "Pour les clients à qui vous donnez un jeton, comme Claude Code, Codex et Cursor",
    oauth: "OAuth",
    oauthHint: "Pour les clients qui se connectent, comme Claude et ChatGPT",
    oauthActions: "Actions OAuth",
    lastWayInHint:
      "Obligatoire tant qu'un tunnel est configuré. Activez l'autre option ou arrêtez d'abord le tunnel.",
    noAuthTitle: "Les jetons Bearer et OAuth sont désactivés",
    noAuthDescription:
      "Tout client qui peut joindre une URL MCP obtient l'accès par défaut ci-dessous. Les jetons et connexions listés ici s'appliquent de nouveau quand vous réactivez l'un ou l'autre.",
    defaultAccess: "Accès par défaut",
    defaultAccessNone: "Aucun (aucun outil)",
    defaultAccessNoneHint:
      "Aucun outil n’est exposé tant que vous ne choisissez pas un niveau d’accès",
    defaultAccessCustom: "Personnalisé",
  },
  access: {
    empty: "Aucun jeton ni aucune connexion pour l'instant.",
    lastUsed: "Dernière utilisation : {{time}}",
    neverUsed: "Jamais utilisée",
    revoke: "Révoquer",
    revokeTitle: "Révoquer {{label}} ?",
    revokeMessage:
      "L’identifiant de {{label}} est révoqué immédiatement. Si les jetons Bearer et OAuth sont désactivés, l’accès par défaut s’applique toujours.",
    revokeFailed: "Impossible de révoquer : {{message}}",
    createToken: "Créer un jeton",
    createTokenHint: "Pour une app ou un script, avec son propre accès",
    signedIn: "Authentifiée",
    createCode: "Créer un code d’approbation",
    createCodeHint: "Approuve une connexion depuis sa page de navigateur",
    waiting: "En attente d’approbation",
    waitingHint: "Redirige vers {{host}} · Code {{code}}",
    review: "Examiner",
    loadFailed: "Impossible de charger les jetons et les connexions : {{message}}",
  },
  presets: {
    label: "Accès",
    read: "Lecture seule",
    orchestrate: "Orchestration",
    full: "Complet",
    readHint: "Voit les hôtes, les workspaces, les agents et la sortie des terminaux",
    orchestrateHint:
      "Lance aussi agents et scripts, envoie des prompts, traite les autorisations et pilote les terminaux",
    fullHint:
      "Inclut Orchestration, la création et l’archivage de workspaces et la gestion des planifications",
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
  approval: {
    title: "Approuver une connexion",
    description: "{{app}} veut utiliser les outils Paseo sur {{host}}.",
    returnsTo: "Redirige vers",
    codeHint: "N’approuvez que si la page de connexion affiche le même code.",
    approve: "Approuver",
    deny: "Refuser",
    failed: "Impossible de répondre à la connexion : {{message}}",
  },
  code: {
    title: "Créer un code d’approbation",
    hint: "Saisissez le code sur la page de connexion, sous Enter an approval code. Il ne fonctionne qu’une fois et expire dans 10 minutes.",
    create: "Créer le code",
    failed: "Impossible de créer le code : {{message}}",
  },
  connect: {
    title: "Connecter un client",
    other: "Autre client MCP",
    url: "URL MCP",
    config: "Configuration",
    noAuthNotice:
      "Les jetons Bearer et OAuth sont désactivés. Toute personne qui peut joindre cette URL obtient l'accès par défaut.",
    message: "Message",
    open: "Ouvrir {{app}}",
    docs: "Documentation MCP de {{app}}",
    needsPublic:
      "{{app}} se connecte depuis Internet. Ajoutez d'abord un tunnel ou une URL personnalisée.",
    needsSignIn: "{{app}} ne peut pas envoyer de jeton. Activez d'abord OAuth.",
    needsHostUpdate: "Mettez à jour cet hôte pour que {{app}} puisse se connecter.",
    tokenSteps: {
      hermes:
        "Créez un jeton ci-dessous.\nAjoutez la configuration ci-dessous à ~/.hermes/config.yaml.\nDans Hermes, exécutez /reload mcp ou démarrez une nouvelle session.",
      openclaw:
        "Créez un jeton ci-dessous.\nExécutez la commande ci-dessous pour enregistrer Paseo avec le jeton.",
      "claude-code":
        "Créez un jeton ci-dessous.\nExécutez la commande ci-dessous dans un terminal.",
      codex:
        "Créez un jeton ci-dessous.\nExécutez les commandes ci-dessous dans un terminal.\nCodex lit le jeton dans PASEO_MCP_TOKEN au démarrage : définissez aussi cette variable dans le profil de votre shell.",
      cursor:
        "Créez un jeton ci-dessous.\nAjoutez la configuration ci-dessous à ~/.cursor/mcp.json.",
      other:
        "Créez un jeton ci-dessous.\nAjoutez un serveur MCP distant avec l'URL MCP et envoyez le jeton dans l'en-tête Authorization sous la forme Bearer <token>.",
    },
    signInSteps: {
      hermes:
        "Ajoutez la configuration ci-dessous à ~/.hermes/config.yaml.\nExécutez hermes mcp login paseo dans un terminal, puis approuvez la connexion dans Paseo.\nDans Hermes, exécutez /reload mcp ou démarrez une nouvelle session.",
      claude:
        "Choisissez Ouvrir Claude, puis Add.\nChoisissez Connect, puis approuvez la connexion dans Paseo.",
      chatgpt:
        "Copiez l’URL MCP, puis choisissez Ouvrir ChatGPT.\nChoisissez +, puis Add custom MCP server. Collez l’URL et choisissez OAuth.\nCréez-le comme plugin, installez-le, puis approuvez la connexion dans Paseo.",
      poke: "Choisissez Ouvrir Poke, puis ajoutez l’intégration.\nApprouvez la connexion dans Paseo.",
      grok: "Copiez le message, puis choisissez Ouvrir Grok Bot.\nEnvoyez le message à l’un de vos Grok Bots, puis approuvez la connexion dans Paseo.\nTous vos Grok Bots partagent la connexion.",
      "claude-code":
        "Exécutez la commande ci-dessous dans un terminal.\nDans Claude Code, lancez /mcp, choisissez paseo et connectez-vous.\nApprouvez la connexion dans Paseo.",
      cursor:
        "Ajoutez la configuration ci-dessous à ~/.cursor/mcp.json.\nDans les réglages MCP de Cursor, connectez-vous à paseo.\nApprouvez la connexion dans Paseo.",
      openclaw:
        "Exécutez les commandes là où OpenClaw tourne.\nApprouvez la connexion dans Paseo quand la page de connexion s’ouvre.",
      codex:
        "Exécutez les commandes ci-dessous dans un terminal.\nLa commande login ouvre un navigateur. Connectez-vous, puis approuvez la connexion dans Paseo.",
      other:
        "Ajoutez un serveur MCP distant avec l’URL MCP.\nConnectez-vous quand l’app le demande, puis approuvez la connexion dans Paseo.",
    },
    noAuthSteps: {
      hermes:
        "Ajoutez la configuration ci-dessous à ~/.hermes/config.yaml.\nDans Hermes, exécutez /reload mcp ou démarrez une nouvelle session.",
      openclaw: "Exécutez la commande ci-dessous pour enregistrer Paseo.",
      "claude-code": "Exécutez la commande ci-dessous dans un terminal.",
      codex: "Exécutez la commande ci-dessous dans un terminal.",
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
    enableHint: "このホストの /mcp で Paseo のツールを HTTP 公開します",
    statusListening: "待ち受け中",
    statusStopped: "停止",
    saveFailed: "保存できませんでした: {{message}}",
  },
  urls: {
    section: "URL",
    network: "このネットワーク",
    local: "このコンピューター",
    none: "URL を取得するには MCP サーバーをオンにしてください",
    tunnel: "トンネル",
    tunnelHint: "クラウド上のクライアント用の公開 HTTPS URL",
    tunnelAdd: "トンネルを追加",
    tunnelRequiresAuth: "トンネルを使うには Bearer トークンか OAuth をオンにしてください",
    tunnelConnecting: "接続中...",
    tunnelReconnecting: "再接続中...",
    tunnelOpensWhenOn: "{{provider}} · MCP サーバーをオンにすると開きます",
    tunnelEphemeral: "{{provider}} · 再起動すると変わります",
    tunnelFailed: "トンネルを開けませんでした",
    tunnelStop: "トンネルを停止",
    tunnelActions: "トンネルの操作",
    customUrl: "カスタム URL",
    customUrlHint: "このホストに転送する独自の HTTPS アドレス（リバースプロキシなど）",
    customUrlAdd: "カスタム URL を追加",
    customUrlEdit: "編集",
    customUrlRemove: "削除",
    customUrlActions: "カスタム URL の操作",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "セットアップガイド",
    none: "セットアップ手順を見るには MCP サーバーをオンにしてください",
    connect: "クライアントを接続",
    connectHint: "Claude、ChatGPT、Claude Code、Codex、Cursor などの手順",
  },
  auth: {
    section: "認証",
    bearerTokens: "Bearer トークン",
    bearerTokensHint: "トークンを渡すクライアント用（Claude Code、Codex、Cursor など）",
    oauth: "OAuth",
    oauthHint: "サインインするクライアント用（Claude、ChatGPT など）",
    oauthActions: "OAuth の操作",
    lastWayInHint:
      "トンネルの設定中は必須です。先にもう一方をオンにするか、トンネルを停止してください。",
    noAuthTitle: "Bearer トークンと OAuth はオフです",
    noAuthDescription:
      "MCP URL に到達できるすべてのクライアントに、下の既定のアクセス権が与えられます。どちらかをオンに戻すと、ここに表示されているトークンとサインインが再び適用されます。",
    defaultAccess: "デフォルトアクセス",
    defaultAccessNone: "なし（ツールなし）",
    defaultAccessNoneHint: "アクセスレベルを選ぶまでツールは公開されません",
    defaultAccessCustom: "カスタム",
  },
  access: {
    empty: "トークンとサインインはまだありません。",
    lastUsed: "最終使用: {{time}}",
    neverUsed: "未使用",
    revoke: "取り消す",
    revokeTitle: "{{label}} のアクセスを取り消しますか？",
    revokeMessage:
      "{{label}} の認証情報を直ちに失効させます。Bearer トークンと OAuth が両方オフの場合、デフォルトのアクセス権は引き続き適用されます。",
    revokeFailed: "取り消せませんでした: {{message}}",
    createToken: "トークンを作成",
    createTokenHint: "1 つのアプリやスクリプト用。それぞれ独自のアクセス権を持ちます",
    signedIn: "サインイン済み",
    createCode: "承認コードを作成",
    createCodeHint: "ブラウザーのページから 1 回のサインインを承認します",
    waiting: "承認待ち",
    waitingHint: "戻り先 {{host}} · コード {{code}}",
    review: "確認",
    loadFailed: "トークンとサインインを読み込めませんでした: {{message}}",
  },
  presets: {
    label: "アクセス",
    read: "読み取り専用",
    orchestrate: "オーケストレーション",
    full: "フル",
    readHint: "ホスト、ワークスペース、エージェント、ターミナル出力を表示できます",
    orchestrateHint:
      "さらにエージェント起動、プロンプト送信、権限要求への応答、スクリプト実行、ターミナル操作",
    fullHint: "オーケストレーションに加え、ワークスペースの作成・アーカイブとスケジュール管理",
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
  approval: {
    title: "サインインを承認",
    description: "{{app}} が {{host}} で Paseo のツールを使おうとしています。",
    returnsTo: "戻り先",
    codeHint: "サインインページに同じコードが表示されている場合のみ承認してください。",
    approve: "承認",
    deny: "拒否",
    failed: "サインインに応答できませんでした: {{message}}",
  },
  code: {
    title: "承認コードを作成",
    hint: "サインインページの Enter an approval code でコードを入力してください。コードは 1 回だけ使え、10 分で期限切れになります。",
    create: "コードを作成",
    failed: "コードを作成できませんでした: {{message}}",
  },
  connect: {
    title: "クライアントを接続",
    other: "その他の MCP クライアント",
    url: "MCP URL",
    config: "セットアップ",
    noAuthNotice:
      "Bearer トークンと OAuth はオフです。この URL に到達できる誰もが既定のアクセス権を得ます。",
    message: "メッセージ",
    open: "{{app}} を開く",
    docs: "{{app}} の MCP ドキュメント",
    needsPublic:
      "{{app}} はインターネットから接続します。先にトンネルかカスタム URL を追加してください。",
    needsSignIn: "{{app}} はトークンを送れません。先に OAuth をオンにしてください。",
    needsHostUpdate: "{{app}} がサインインできるように、このホストを更新してください。",
    tokenSteps: {
      hermes:
        "下でトークンを作成します。\n下のセットアップを ~/.hermes/config.yaml に追加します。\nHermes で /reload mcp を実行するか、新しいセッションを開始します。",
      openclaw:
        "下でトークンを作成します。\n下のコマンドを実行して、トークン付きで Paseo を保存します。",
      "claude-code": "下でトークンを作成します。\n下のコマンドをターミナルで実行します。",
      codex:
        "下でトークンを作成します。\n下のコマンドをターミナルで実行します。\nCodex は起動時に PASEO_MCP_TOKEN からトークンを読み込むため、この変数をシェルのプロファイルにも設定してください。",
      cursor: "下でトークンを作成します。\n下のセットアップを ~/.cursor/mcp.json に追加します。",
      other:
        "下でトークンを作成します。\nMCP URL でリモート MCP サーバーを追加し、Authorization ヘッダーで Bearer <token> としてトークンを送信します。",
    },
    signInSteps: {
      hermes:
        "下のセットアップを ~/.hermes/config.yaml に追加します。\nターミナルで hermes mcp login paseo を実行し、Paseo でサインインを承認します。\nHermes で /reload mcp を実行するか、新しいセッションを開始します。",
      claude:
        "「Claude を開く」を選び、Add を選びます。\nConnect を選び、Paseo でサインインを承認します。",
      chatgpt:
        "MCP URL をコピーし、「ChatGPT を開く」を選びます。\n+ を選び、Add custom MCP server を選びます。URL を貼り付けて OAuth を選びます。\nプラグインとして作成してインストールし、Paseo でサインインを承認します。",
      poke: "「Poke を開く」を選び、連携を追加します。\nPaseo でサインインを承認します。",
      grok: "メッセージをコピーし、「Grok Bot を開く」を選びます。\nいずれかの Grok Bot にメッセージを送り、Paseo でサインインを承認します。\nすべての Grok Bot がこの接続を共有します。",
      "claude-code":
        "下のコマンドをターミナルで実行します。\nClaude Code で /mcp を実行し、paseo を選んでサインインします。\nPaseo でサインインを承認します。",
      cursor:
        "下のセットアップを ~/.cursor/mcp.json に追加します。\nCursor の MCP 設定で paseo にサインインします。\nPaseo でサインインを承認します。",
      openclaw:
        "OpenClaw が動いている環境でコマンドを実行します。\nログインが開いたら、Paseo でサインインを承認します。",
      codex:
        "下のコマンドをターミナルで実行します。\nlogin コマンドでブラウザーが開きます。そこでサインインし、Paseo でサインインを承認します。",
      other:
        "MCP URL でリモート MCP サーバーを追加します。\nアプリに求められたらサインインし、Paseo でサインインを承認します。",
    },
    noAuthSteps: {
      hermes:
        "下のセットアップを ~/.hermes/config.yaml に追加します。\nHermes で /reload mcp を実行するか、新しいセッションを開始します。",
      openclaw: "下のコマンドを実行して Paseo を保存します。",
      "claude-code": "下のコマンドをターミナルで実行します。",
      codex: "下のコマンドをターミナルで実行します。",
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
    enableHint: "이 호스트의 /mcp에서 HTTP로 Paseo 도구를 제공합니다",
    statusListening: "수신 중",
    statusStopped: "중지됨",
    saveFailed: "저장하지 못했습니다: {{message}}",
  },
  urls: {
    section: "URL",
    network: "이 네트워크",
    local: "이 컴퓨터",
    none: "URL을 받으려면 MCP 서버를 켜세요",
    tunnel: "터널",
    tunnelHint: "클라우드 클라이언트를 위한 공개 HTTPS URL",
    tunnelAdd: "터널 추가",
    tunnelRequiresAuth: "터널을 사용하려면 Bearer 토큰 또는 OAuth를 켜세요",
    tunnelConnecting: "연결 중...",
    tunnelReconnecting: "다시 연결 중...",
    tunnelOpensWhenOn: "{{provider}} · MCP 서버를 켜면 열립니다",
    tunnelEphemeral: "{{provider}} · 다시 시작하면 바뀝니다",
    tunnelFailed: "터널을 열 수 없습니다",
    tunnelStop: "터널 중지",
    tunnelActions: "터널 작업",
    customUrl: "사용자 지정 URL",
    customUrlHint: "이 호스트로 전달하는 직접 운영하는 HTTPS 주소입니다(예: 리버스 프록시)",
    customUrlAdd: "사용자 지정 URL 추가",
    customUrlEdit: "편집",
    customUrlRemove: "제거",
    customUrlActions: "사용자 지정 URL 작업",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "설정 가이드",
    none: "설정 단계를 보려면 MCP 서버를 켜세요",
    connect: "클라이언트 연결",
    connectHint: "Claude, ChatGPT, Claude Code, Codex, Cursor 등의 설정 단계",
  },
  auth: {
    section: "인증",
    bearerTokens: "Bearer 토큰",
    bearerTokensHint: "토큰을 받는 클라이언트용(예: Claude Code, Codex, Cursor)",
    oauth: "OAuth",
    oauthHint: "로그인하는 클라이언트용(예: Claude, ChatGPT)",
    oauthActions: "OAuth 작업",
    lastWayInHint: "터널이 설정된 동안 필수입니다. 먼저 다른 옵션을 켜거나 터널을 중지하세요.",
    noAuthTitle: "Bearer 토큰과 OAuth가 꺼져 있습니다",
    noAuthDescription:
      "MCP URL에 접근할 수 있는 모든 클라이언트가 아래 기본 접근 권한을 받습니다. 둘 중 하나를 다시 켜면 여기에 나열된 토큰과 로그인이 다시 적용됩니다.",
    defaultAccess: "기본 접근 권한",
    defaultAccessNone: "없음(도구 없음)",
    defaultAccessNoneHint: "접근 수준을 선택하기 전까지 도구가 노출되지 않습니다",
    defaultAccessCustom: "사용자 지정",
  },
  access: {
    empty: "아직 토큰이나 로그인이 없습니다.",
    lastUsed: "마지막 사용: {{time}}",
    neverUsed: "사용한 적 없음",
    revoke: "접근 취소",
    revokeTitle: "{{label}}의 접근을 취소할까요?",
    revokeMessage:
      "{{label}}의 자격 증명이 즉시 취소됩니다. Bearer 토큰과 OAuth가 모두 꺼져 있으면 기본 접근 권한이 계속 적용됩니다.",
    revokeFailed: "접근을 취소하지 못했습니다: {{message}}",
    createToken: "토큰 만들기",
    createTokenHint: "하나의 앱이나 스크립트용이며, 고유한 접근 권한을 가집니다",
    signedIn: "로그인됨",
    createCode: "승인 코드 만들기",
    createCodeHint: "브라우저 페이지에서 로그인 한 건을 승인합니다",
    waiting: "승인 대기 중",
    waitingHint: "돌아갈 주소 {{host}} · 코드 {{code}}",
    review: "검토",
    loadFailed: "토큰과 로그인을 불러오지 못했습니다: {{message}}",
  },
  presets: {
    label: "접근 권한",
    read: "읽기 전용",
    orchestrate: "오케스트레이션",
    full: "전체",
    readHint: "호스트, 워크스페이스, 에이전트, 터미널 출력을 봅니다",
    orchestrateHint:
      "에이전트 시작, 프롬프트 전송, 권한 요청 응답, 스크립트 실행, 터미널 조작도 가능",
    fullHint: "오케스트레이션에 워크스페이스 생성·보관 및 예약 관리 추가",
  },
  token: {
    title: "토큰 만들기",
    name: "이름",
    namePlaceholder: "내 앱",
    create: "토큰 만들기",
    copyNow: "지금 이 토큰을 복사하세요. Paseo는 지문만 보관하므로 다시 표시할 수 없습니다.",
    failed: "토큰을 만들지 못했습니다: {{message}}",
  },
  approval: {
    title: "로그인 승인",
    description: "{{app}}에서 {{host}}의 Paseo 도구를 사용하려고 합니다.",
    returnsTo: "돌아갈 주소",
    codeHint: "로그인 페이지에 같은 코드가 표시될 때만 승인하세요.",
    approve: "승인",
    deny: "거부",
    failed: "로그인 요청에 응답하지 못했습니다: {{message}}",
  },
  code: {
    title: "승인 코드 만들기",
    hint: "로그인 페이지의 Enter an approval code에 코드를 입력하세요. 한 번만 사용할 수 있으며 10분 후 만료됩니다.",
    create: "코드 만들기",
    failed: "코드를 만들지 못했습니다: {{message}}",
  },
  connect: {
    title: "클라이언트 연결",
    other: "기타 MCP 클라이언트",
    url: "MCP URL",
    config: "설정",
    noAuthNotice:
      "Bearer 토큰과 OAuth가 꺼져 있습니다. 이 URL에 접근할 수 있는 누구나 기본 접근 권한을 받습니다.",
    message: "메시지",
    open: "{{app}} 열기",
    docs: "{{app}} MCP 문서",
    needsPublic: "{{app}}은(는) 인터넷에서 연결합니다. 먼저 터널이나 사용자 지정 URL을 추가하세요.",
    needsSignIn: "{{app}}은(는) 토큰을 보낼 수 없습니다. 먼저 OAuth를 켜세요.",
    needsHostUpdate: "{{app}}이(가) 로그인할 수 있도록 이 호스트를 업데이트하세요.",
    tokenSteps: {
      hermes:
        "아래에서 토큰을 만드세요.\n아래 설정을 ~/.hermes/config.yaml에 추가하세요.\nHermes에서 /reload mcp를 실행하거나 새 세션을 시작하세요.",
      openclaw: "아래에서 토큰을 만듭니다.\n아래 명령을 실행해 토큰과 함께 Paseo를 저장합니다.",
      "claude-code": "아래에서 토큰을 만드세요.\n아래 명령을 터미널에서 실행하세요.",
      codex:
        "아래에서 토큰을 만듭니다.\n아래 명령을 터미널에서 실행합니다.\nCodex는 시작할 때 PASEO_MCP_TOKEN에서 토큰을 읽으므로 셸 프로필에도 이 변수를 설정하세요.",
      cursor: "아래에서 토큰을 만드세요.\n아래 설정을 ~/.cursor/mcp.json에 추가하세요.",
      other:
        "아래에서 토큰을 만듭니다.\nMCP URL로 원격 MCP 서버를 추가하고 Authorization 헤더에 Bearer <token> 형식으로 토큰을 보냅니다.",
    },
    signInSteps: {
      hermes:
        "아래 설정을 ~/.hermes/config.yaml에 추가하세요.\n터미널에서 hermes mcp login paseo를 실행한 다음 Paseo에서 로그인을 승인하세요.\nHermes에서 /reload mcp를 실행하거나 새 세션을 시작하세요.",
      claude:
        "Claude 열기를 선택한 다음 Add를 선택하세요.\nConnect를 선택한 다음 Paseo에서 로그인을 승인하세요.",
      chatgpt:
        "MCP URL을 복사한 다음 ChatGPT 열기를 선택하세요.\n+를 선택한 다음 Add custom MCP server를 선택하세요. URL을 붙여넣고 OAuth를 선택하세요.\n플러그인으로 만들어 설치한 다음 Paseo에서 로그인을 승인하세요.",
      poke: "Poke 열기를 선택한 다음 통합을 추가하세요.\nPaseo에서 로그인을 승인하세요.",
      grok: "메시지를 복사한 다음 Grok Bot 열기를 선택하세요.\nGrok Bot 중 하나에 메시지를 보낸 다음 Paseo에서 로그인을 승인하세요.\n모든 Grok Bot이 이 연결을 공유합니다.",
      "claude-code":
        "아래 명령을 터미널에서 실행하세요.\nClaude Code에서 /mcp를 실행하고 paseo를 선택한 다음 로그인하세요.\nPaseo에서 로그인을 승인하세요.",
      cursor:
        "아래 설정을 ~/.cursor/mcp.json에 추가하세요.\nCursor의 MCP 설정에서 paseo에 로그인하세요.\nPaseo에서 로그인을 승인하세요.",
      openclaw:
        "OpenClaw가 실행되는 곳에서 명령어를 실행하세요.\n로그인이 열리면 Paseo에서 로그인을 승인하세요.",
      codex:
        "아래 명령을 터미널에서 실행하세요.\nlogin 명령이 브라우저를 엽니다. 거기서 로그인한 다음 Paseo에서 로그인을 승인하세요.",
      other:
        "MCP URL로 원격 MCP 서버를 추가하세요.\n앱이 요청하면 로그인한 다음 Paseo에서 로그인을 승인하세요.",
    },
    noAuthSteps: {
      hermes:
        "아래 설정을 ~/.hermes/config.yaml에 추가하세요.\nHermes에서 /reload mcp를 실행하거나 새 세션을 시작하세요.",
      openclaw: "아래 명령을 실행해 Paseo를 저장합니다.",
      "claude-code": "아래 명령을 터미널에서 실행하세요.",
      codex: "아래 명령을 터미널에서 실행합니다.",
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
    enableHint: "Serve as ferramentas do Paseo via HTTP em /mcp neste host",
    statusListening: "Escutando",
    statusStopped: "Parado",
    saveFailed: "Não foi possível salvar: {{message}}",
  },
  urls: {
    section: "URLs",
    network: "Esta rede",
    local: "Este computador",
    none: "Ative o Servidor MCP para obter uma URL",
    tunnel: "Túnel",
    tunnelHint: "Uma URL HTTPS pública para clientes na nuvem",
    tunnelAdd: "Adicionar túnel",
    tunnelRequiresAuth: "Ative Tokens Bearer ou OAuth para usar um túnel",
    tunnelConnecting: "Conectando...",
    tunnelReconnecting: "Reconectando...",
    tunnelOpensWhenOn: "{{provider}} · Abre quando o Servidor MCP é ativado",
    tunnelEphemeral: "{{provider}} · Muda quando reinicia",
    tunnelFailed: "Não foi possível abrir o túnel",
    tunnelStop: "Parar túnel",
    tunnelActions: "Ações do túnel",
    customUrl: "URL personalizada",
    customUrlHint: "Seu próprio endereço HTTPS que encaminha para este host, como um proxy reverso",
    customUrlAdd: "Adicionar URL personalizada",
    customUrlEdit: "Editar",
    customUrlRemove: "Remover",
    customUrlActions: "Ações da URL personalizada",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "Guias de configuração",
    none: "Ative o Servidor MCP para ver os passos de configuração",
    connect: "Conectar um cliente",
    connectHint: "Passos para Claude, ChatGPT, Claude Code, Codex, Cursor e mais",
  },
  auth: {
    section: "Autenticação",
    bearerTokens: "Tokens Bearer",
    bearerTokensHint: "Para clientes que recebem um token seu, como Claude Code, Codex e Cursor",
    oauth: "OAuth",
    oauthHint: "Para clientes que fazem login, como Claude e ChatGPT",
    oauthActions: "Ações do OAuth",
    lastWayInHint:
      "Obrigatório enquanto houver um túnel. Ative a outra opção ou pare o túnel primeiro.",
    noAuthTitle: "Os tokens Bearer e o OAuth estão desativados",
    noAuthDescription:
      "Todo cliente que alcança uma URL do MCP recebe o acesso padrão abaixo. Os tokens e logins listados aqui voltam a valer quando você ativa qualquer um dos dois.",
    defaultAccess: "Acesso padrão",
    defaultAccessNone: "Nenhum (sem ferramentas)",
    defaultAccessNoneHint: "Nenhuma ferramenta é exposta até você escolher um nível de acesso",
    defaultAccessCustom: "Personalizado",
  },
  access: {
    empty: "Nenhum token ou login ainda.",
    lastUsed: "Último uso: {{time}}",
    neverUsed: "Nunca usado",
    revoke: "Revogar",
    revokeTitle: "Revogar {{label}}?",
    revokeMessage:
      "A credencial de {{label}} é revogada imediatamente. Com os tokens Bearer e o OAuth desativados, o acesso padrão continua valendo.",
    revokeFailed: "Não foi possível revogar: {{message}}",
    createToken: "Criar token",
    createTokenHint: "Para um app ou script, com acesso próprio",
    signedIn: "Com login",
    createCode: "Criar código de aprovação",
    createCodeHint: "Aprova um login pela página dele no navegador",
    waiting: "Aguardando aprovação",
    waitingHint: "Retorna para {{host}} · Código {{code}}",
    review: "Revisar",
    loadFailed: "Não foi possível carregar os tokens e logins: {{message}}",
  },
  presets: {
    label: "Acesso",
    read: "Somente leitura",
    orchestrate: "Orquestrar",
    full: "Completo",
    readHint: "Vê hosts, workspaces, agentes e a saída dos terminais",
    orchestrateHint:
      "Também inicia agentes, envia prompts, decide permissões, executa scripts e controla terminais",
    fullHint: "Inclui Orquestrar e permite criar e arquivar workspaces e gerenciar agendamentos",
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
  approval: {
    title: "Aprovar um login",
    description: "{{app}} quer usar as ferramentas do Paseo em {{host}}.",
    returnsTo: "Retorna para",
    codeHint: "Aprove apenas se a página de login mostrar o mesmo código.",
    approve: "Aprovar",
    deny: "Negar",
    failed: "Não foi possível responder ao login: {{message}}",
  },
  code: {
    title: "Criar código de aprovação",
    hint: "Digite o código na página de login, em Enter an approval code. Ele funciona uma vez e expira em 10 minutos.",
    create: "Criar código",
    failed: "Não foi possível criar o código: {{message}}",
  },
  connect: {
    title: "Conectar um cliente",
    other: "Outro cliente MCP",
    url: "URL do MCP",
    config: "Configuração",
    noAuthNotice:
      "Os tokens Bearer e o OAuth estão desativados. Qualquer pessoa que alcance esta URL recebe o acesso padrão.",
    message: "Mensagem",
    open: "Abrir {{app}}",
    docs: "Documentação de MCP do {{app}}",
    needsPublic:
      "{{app}} se conecta pela internet. Adicione um túnel ou uma URL personalizada primeiro.",
    needsSignIn: "{{app}} não consegue enviar um token. Ative o OAuth primeiro.",
    needsHostUpdate: "Atualize este host para que {{app}} possa fazer login.",
    tokenSteps: {
      hermes:
        "Crie um token abaixo.\nAdicione a configuração abaixo em ~/.hermes/config.yaml.\nNo Hermes, execute /reload mcp ou inicie uma nova sessão.",
      openclaw: "Crie um token abaixo.\nExecute o comando abaixo para salvar o Paseo com o token.",
      "claude-code": "Crie um token abaixo.\nExecute o comando abaixo em um terminal.",
      codex:
        "Crie um token abaixo.\nExecute os comandos abaixo em um terminal.\nO Codex lê o token de PASEO_MCP_TOKEN ao iniciar, então defina essa variável também no perfil do seu shell.",
      cursor: "Crie um token abaixo.\nAdicione a configuração abaixo em ~/.cursor/mcp.json.",
      other:
        "Crie um token abaixo.\nAdicione um servidor MCP remoto com a URL de MCP e envie o token no cabeçalho Authorization como Bearer <token>.",
    },
    signInSteps: {
      hermes:
        "Adicione a configuração abaixo em ~/.hermes/config.yaml.\nExecute hermes mcp login paseo em um terminal e aprove o login no Paseo.\nNo Hermes, execute /reload mcp ou inicie uma nova sessão.",
      claude: "Escolha Abrir Claude e depois Add.\nEscolha Connect e aprove o login no Paseo.",
      chatgpt:
        "Copie a URL do MCP e escolha Abrir ChatGPT.\nEscolha + e depois Add custom MCP server. Cole a URL e escolha OAuth.\nCrie-o como plugin, instale-o e aprove o login no Paseo.",
      poke: "Escolha Abrir Poke e adicione a integração.\nAprove o login no Paseo.",
      grok: "Copie a mensagem e escolha Abrir Grok Bot.\nEnvie a mensagem para qualquer um dos seus Grok Bots e aprove o login no Paseo.\nTodos os seus Grok Bots compartilham a conexão.",
      "claude-code":
        "Execute o comando abaixo em um terminal.\nNo Claude Code, execute /mcp, escolha paseo e faça login.\nAprove o login no Paseo.",
      cursor:
        "Adicione a configuração abaixo em ~/.cursor/mcp.json.\nNas configurações de MCP do Cursor, faça login em paseo.\nAprove o login no Paseo.",
      openclaw:
        "Execute os comandos onde o OpenClaw roda.\nAprove o login no Paseo quando ele abrir.",
      codex:
        "Execute os comandos abaixo em um terminal.\nO comando login abre um navegador. Faça login nele e aprove o login no Paseo.",
      other:
        "Adicione um servidor MCP remoto com a URL do MCP.\nFaça login quando o app pedir e aprove o login no Paseo.",
    },
    noAuthSteps: {
      hermes:
        "Adicione a configuração abaixo em ~/.hermes/config.yaml.\nNo Hermes, execute /reload mcp ou inicie uma nova sessão.",
      openclaw: "Execute o comando abaixo para salvar o Paseo.",
      "claude-code": "Execute o comando abaixo em um terminal.",
      codex: "Execute o comando abaixo em um terminal.",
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
    enableHint: "Предоставляет инструменты Paseo по HTTP по пути /mcp на этом хосте",
    statusListening: "Слушает",
    statusStopped: "Остановлен",
    saveFailed: "Не удалось сохранить: {{message}}",
  },
  urls: {
    section: "URL-адреса",
    network: "Эта сеть",
    local: "Этот компьютер",
    none: "Включите MCP-сервер, чтобы получить URL",
    tunnel: "Туннель",
    tunnelHint: "Публичный HTTPS-URL для клиентов в облаке",
    tunnelAdd: "Добавить туннель",
    tunnelRequiresAuth: "Включите Bearer-токены или OAuth, чтобы использовать туннель",
    tunnelConnecting: "Подключение...",
    tunnelReconnecting: "Переподключение...",
    tunnelOpensWhenOn: "{{provider}} · Откроется при включении MCP-сервера",
    tunnelEphemeral: "{{provider}} · Меняется при перезапуске",
    tunnelFailed: "Не удалось открыть туннель",
    tunnelStop: "Остановить туннель",
    tunnelActions: "Действия с туннелем",
    customUrl: "Свой URL",
    customUrlHint:
      "Ваш собственный HTTPS-адрес, который перенаправляет на этот хост, например обратный прокси",
    customUrlAdd: "Добавить свой URL",
    customUrlEdit: "Изменить",
    customUrlRemove: "Удалить",
    customUrlActions: "Действия со своим URL",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "Инструкции по настройке",
    none: "Включите MCP-сервер, чтобы увидеть инструкции по настройке",
    connect: "Подключить клиент",
    connectHint: "Шаги для Claude, ChatGPT, Claude Code, Codex, Cursor и других",
  },
  auth: {
    section: "Аутентификация",
    bearerTokens: "Bearer-токены",
    bearerTokensHint:
      "Для клиентов, которым вы выдаёте токен, например Claude Code, Codex и Cursor",
    oauth: "OAuth",
    oauthHint: "Для клиентов, которые входят сами, например Claude и ChatGPT",
    oauthActions: "Действия OAuth",
    lastWayInHint:
      "Обязательно, пока настроен туннель. Сначала включите другой вариант или остановите туннель.",
    noAuthTitle: "Bearer-токены и OAuth выключены",
    noAuthDescription:
      "Любой клиент, который может обратиться к URL MCP, получает доступ по умолчанию ниже. Токены и входы из этого списка снова начнут действовать, когда вы включите любой из вариантов.",
    defaultAccess: "Доступ по умолчанию",
    defaultAccessNone: "Нет (без инструментов)",
    defaultAccessNoneHint: "Инструменты скрыты, пока вы не выберете уровень доступа",
    defaultAccessCustom: "Особый",
  },
  access: {
    empty: "Токенов и входов пока нет.",
    lastUsed: "Последнее использование: {{time}}",
    neverUsed: "Не использовалось",
    revoke: "Отозвать",
    revokeTitle: "Отозвать доступ {{label}}?",
    revokeMessage:
      "Учётные данные {{label}} сразу отзываются. Если Bearer-токены и OAuth отключены, доступ по умолчанию сохраняется.",
    revokeFailed: "Не удалось отозвать доступ: {{message}}",
    createToken: "Создать токен",
    createTokenHint: "Для одного приложения или скрипта, со своим доступом",
    signedIn: "Вход выполнен",
    createCode: "Создать код подтверждения",
    createCodeHint: "Подтверждает один вход с его страницы в браузере",
    waiting: "Ожидают подтверждения",
    waitingHint: "Возврат на {{host}} · Код {{code}}",
    review: "Проверить",
    loadFailed: "Не удалось загрузить токены и входы: {{message}}",
  },
  presets: {
    label: "Доступ",
    read: "Только чтение",
    orchestrate: "Оркестрация",
    full: "Полный",
    readHint: "Видит хосты, рабочие пространства, агентов и вывод терминалов",
    orchestrateHint:
      "Также запускает агентов и скрипты, отправляет промпты, отвечает на запросы разрешений и управляет терминалами",
    fullHint:
      "Включает «Оркестрацию», создание и архивацию рабочих пространств и управление расписаниями",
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
  approval: {
    title: "Подтвердить вход",
    description: "{{app}} хочет использовать инструменты Paseo на {{host}}.",
    returnsTo: "Возврат на",
    codeHint: "Подтверждайте, только если на странице входа показан тот же код.",
    approve: "Подтвердить",
    deny: "Отклонить",
    failed: "Не удалось ответить на запрос входа: {{message}}",
  },
  code: {
    title: "Создать код подтверждения",
    hint: "Введите код на странице входа в пункте «Enter an approval code». Он работает один раз и истекает через 10 минут.",
    create: "Создать код",
    failed: "Не удалось создать код: {{message}}",
  },
  connect: {
    title: "Подключить клиент",
    other: "Другой MCP-клиент",
    url: "URL MCP",
    config: "Настройка",
    noAuthNotice:
      "Bearer-токены и OAuth выключены. Любой, кто может обратиться к этому URL, получает доступ по умолчанию.",
    message: "Сообщение",
    open: "Открыть {{app}}",
    docs: "Документация MCP для {{app}}",
    needsPublic: "{{app}} подключается из интернета. Сначала добавьте туннель или свой URL.",
    needsSignIn: "{{app}} не может отправить токен. Сначала включите OAuth.",
    needsHostUpdate: "Обновите этот хост, чтобы {{app}} мог войти.",
    tokenSteps: {
      hermes:
        "Создайте токен ниже.\nДобавьте настройку ниже в ~/.hermes/config.yaml.\nВ Hermes выполните /reload mcp или начните новый сеанс.",
      openclaw: "Создайте токен ниже.\nВыполните команду ниже, чтобы сохранить Paseo с токеном.",
      "claude-code": "Создайте токен ниже.\nВыполните команду ниже в терминале.",
      codex:
        "Создайте токен ниже.\nВыполните команды ниже в терминале.\nCodex читает токен из PASEO_MCP_TOKEN при запуске, поэтому задайте эту переменную и в профиле оболочки.",
      cursor: "Создайте токен ниже.\nДобавьте настройку ниже в ~/.cursor/mcp.json.",
      other:
        "Создайте токен ниже.\nДобавьте удалённый MCP-сервер с URL MCP и отправляйте токен в заголовке Authorization в виде Bearer <token>.",
    },
    signInSteps: {
      hermes:
        "Добавьте настройку ниже в ~/.hermes/config.yaml.\nВыполните hermes mcp login paseo в терминале, затем подтвердите вход в Paseo.\nВ Hermes выполните /reload mcp или начните новый сеанс.",
      claude:
        "Выберите «Открыть Claude», затем «Add».\nВыберите «Connect», затем подтвердите вход в Paseo.",
      chatgpt:
        "Скопируйте URL MCP, затем выберите «Открыть ChatGPT».\nВыберите «+», затем «Add custom MCP server». Вставьте URL и выберите OAuth.\nСоздайте его как плагин, установите, затем подтвердите вход в Paseo.",
      poke: "Выберите «Открыть Poke», затем добавьте интеграцию.\nПодтвердите вход в Paseo.",
      grok: "Скопируйте сообщение, затем выберите «Открыть Grok Bot».\nОтправьте сообщение любому из ваших Grok Bots, затем подтвердите вход в Paseo.\nВсе ваши Grok Bots используют одно подключение.",
      "claude-code":
        "Выполните команду ниже в терминале.\nВ Claude Code выполните /mcp, выберите paseo и войдите.\nПодтвердите вход в Paseo.",
      cursor:
        "Добавьте настройку ниже в ~/.cursor/mcp.json.\nВ настройках MCP в Cursor войдите в paseo.\nПодтвердите вход в Paseo.",
      openclaw:
        "Выполните команды там, где работает OpenClaw.\nКогда откроется вход, подтвердите его в Paseo.",
      codex:
        "Выполните команды ниже в терминале.\nКоманда login откроет браузер. Войдите там, затем подтвердите вход в Paseo.",
      other:
        "Добавьте удалённый MCP-сервер с URL MCP.\nВойдите, когда приложение попросит, затем подтвердите вход в Paseo.",
    },
    noAuthSteps: {
      hermes:
        "Добавьте настройку ниже в ~/.hermes/config.yaml.\nВ Hermes выполните /reload mcp или начните новый сеанс.",
      openclaw: "Выполните команду ниже, чтобы сохранить Paseo.",
      "claude-code": "Выполните команду ниже в терминале.",
      codex: "Выполните команду ниже в терминале.",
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
    enableHint: "在此主机的 /mcp 路径通过 HTTP 提供 Paseo 工具",
    statusListening: "监听中",
    statusStopped: "已停止",
    saveFailed: "无法保存：{{message}}",
  },
  urls: {
    section: "URL",
    network: "此网络",
    local: "本机",
    none: "开启 MCP 服务器以获取 URL",
    tunnel: "隧道",
    tunnelHint: "供云端客户端使用的公共 HTTPS URL",
    tunnelAdd: "添加隧道",
    tunnelRequiresAuth: "开启 Bearer 令牌或 OAuth 后才能使用隧道",
    tunnelConnecting: "正在连接...",
    tunnelReconnecting: "正在重新连接...",
    tunnelOpensWhenOn: "{{provider}} · 开启 MCP 服务器后打开",
    tunnelEphemeral: "{{provider}} · 重启后会改变",
    tunnelFailed: "无法打开隧道",
    tunnelStop: "停止隧道",
    tunnelActions: "隧道操作",
    customUrl: "自定义 URL",
    customUrlHint: "你自己的 HTTPS 地址，转发到此主机，例如反向代理",
    customUrlAdd: "添加自定义 URL",
    customUrlEdit: "编辑",
    customUrlRemove: "移除",
    customUrlActions: "自定义 URL 操作",
    customUrlPlaceholder: "https://mcp.example.com",
  },
  guides: {
    section: "设置指南",
    none: "开启 MCP 服务器以查看设置步骤",
    connect: "连接客户端",
    connectHint: "Claude、ChatGPT、Claude Code、Codex、Cursor 等的步骤",
  },
  auth: {
    section: "身份验证",
    bearerTokens: "Bearer 令牌",
    bearerTokensHint: "适用于你提供令牌的客户端，例如 Claude Code、Codex 和 Cursor",
    oauth: "OAuth",
    oauthHint: "适用于自行登录的客户端，例如 Claude 和 ChatGPT",
    oauthActions: "OAuth 操作",
    lastWayInHint: "配置隧道时必须开启。请先开启另一项或停止隧道。",
    noAuthTitle: "Bearer 令牌和 OAuth 已关闭",
    noAuthDescription:
      "任何能访问 MCP URL 的客户端都会获得下方的默认访问权限。重新开启任一项后，这里列出的令牌和登录会再次生效。",
    defaultAccess: "默认访问权限",
    defaultAccessNone: "无（无工具）",
    defaultAccessNoneHint: "在选择访问级别之前不会公开任何工具",
    defaultAccessCustom: "自定义",
  },
  access: {
    empty: "还没有令牌或登录。",
    lastUsed: "上次使用：{{time}}",
    neverUsed: "从未使用",
    revoke: "撤销",
    revokeTitle: "撤销 {{label}}？",
    revokeMessage:
      "这会立即撤销 {{label}} 的凭据。Bearer 令牌和 OAuth 都关闭时，默认访问权限仍然适用。",
    revokeFailed: "无法撤销：{{message}}",
    createToken: "创建令牌",
    createTokenHint: "用于一个应用或脚本，拥有独立的访问权限",
    signedIn: "已登录",
    createCode: "创建批准码",
    createCodeHint: "在其浏览器页面上批准一次登录",
    waiting: "等待批准",
    waitingHint: "返回至 {{host}} · 代码 {{code}}",
    review: "查看",
    loadFailed: "无法加载令牌和登录：{{message}}",
  },
  presets: {
    label: "访问权限",
    read: "只读",
    orchestrate: "编排",
    full: "完全",
    readHint: "可查看主机、工作区、智能体和终端输出",
    orchestrateHint: "还可启动智能体、发送提示词、回应权限请求、运行脚本和操作终端",
    fullHint: "包含“编排”的所有权限，还可创建和归档工作区、管理计划任务",
  },
  token: {
    title: "创建令牌",
    name: "名称",
    namePlaceholder: "我的应用",
    create: "创建令牌",
    copyNow: "请立即复制此令牌。Paseo 只保留其指纹，无法再次显示。",
    failed: "无法创建令牌：{{message}}",
  },
  approval: {
    title: "批准登录",
    description: "{{app}} 想在 {{host}} 上使用 Paseo 工具。",
    returnsTo: "返回至",
    codeHint: "仅在登录页面显示相同代码时批准。",
    approve: "批准",
    deny: "拒绝",
    failed: "无法响应登录请求：{{message}}",
  },
  code: {
    title: "创建批准码",
    hint: "在登录页面的 Enter an approval code 中输入此代码。它只能使用一次，10 分钟后过期。",
    create: "创建代码",
    failed: "无法创建代码：{{message}}",
  },
  connect: {
    title: "连接客户端",
    other: "其他 MCP 客户端",
    url: "MCP URL",
    config: "配置",
    noAuthNotice: "Bearer 令牌和 OAuth 已关闭。任何能访问此 URL 的人都会获得默认访问权限。",
    message: "消息",
    open: "打开 {{app}}",
    docs: "{{app}} MCP 文档",
    needsPublic: "{{app}} 从互联网连接。请先添加隧道或自定义 URL。",
    needsSignIn: "{{app}} 无法发送令牌。请先开启 OAuth。",
    needsHostUpdate: "请更新此主机，以便 {{app}} 可以登录。",
    tokenSteps: {
      hermes:
        "在下方创建令牌。\n将下方配置添加到 ~/.hermes/config.yaml。\n在 Hermes 中运行 /reload mcp，或开始新会话。",
      openclaw: "在下方创建令牌。\n运行下方命令，带令牌保存 Paseo。",
      "claude-code": "在下方创建令牌。\n在终端中运行下方命令。",
      codex:
        "在下方创建令牌。\n在终端中运行下方命令。\nCodex 启动时从 PASEO_MCP_TOKEN 读取令牌，因此也请在 shell 配置文件中设置该变量。",
      cursor: "在下方创建令牌。\n将下方配置添加到 ~/.cursor/mcp.json。",
      other:
        "在下方创建令牌。\n使用 MCP URL 添加远程 MCP 服务器，并在 Authorization 请求头中以 Bearer <token> 发送令牌。",
    },
    signInSteps: {
      hermes:
        "将下方配置添加到 ~/.hermes/config.yaml。\n在终端运行 hermes mcp login paseo，然后在 Paseo 中批准登录。\n在 Hermes 中运行 /reload mcp，或开始新会话。",
      claude: "选择“打开 Claude”，然后选择 Add。\n选择 Connect，然后在 Paseo 中批准登录。",
      chatgpt:
        "复制 MCP URL，然后选择“打开 ChatGPT”。\n选择 +，然后选择 Add custom MCP server。粘贴 URL 并选择 OAuth。\n将其创建为插件并安装，然后在 Paseo 中批准登录。",
      poke: "选择“打开 Poke”，然后添加集成。\n在 Paseo 中批准登录。",
      grok: "复制消息，然后选择“打开 Grok Bot”。\n将消息发送给任意一个 Grok Bot，然后在 Paseo 中批准登录。\n你的所有 Grok Bot 共享此连接。",
      "claude-code":
        "在终端中运行下方命令。\n在 Claude Code 中运行 /mcp，选择 paseo 并登录。\n在 Paseo 中批准登录。",
      cursor:
        "将下方配置添加到 ~/.cursor/mcp.json。\n在 Cursor 的 MCP 设置中登录 paseo。\n在 Paseo 中批准登录。",
      openclaw: "在运行 OpenClaw 的地方运行这些命令。\n登录打开后，在 Paseo 中批准登录。",
      codex:
        "在终端中运行下方命令。\nlogin 命令会打开浏览器。在那里登录，然后在 Paseo 中批准登录。",
      other: "使用 MCP URL 添加远程 MCP 服务器。\n在应用提示时登录，然后在 Paseo 中批准登录。",
    },
    noAuthSteps: {
      hermes:
        "将下方配置添加到 ~/.hermes/config.yaml。\n在 Hermes 中运行 /reload mcp，或开始新会话。",
      openclaw: "运行下方命令保存 Paseo。",
      "claude-code": "在终端中运行下方命令。",
      codex: "在终端中运行下方命令。",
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
