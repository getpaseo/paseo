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
    tunnel: "Tunnel",
    tunnelHint: "Adds a public HTTPS address for apps that run in the cloud",
    tunnelRequiresAuth: "Turn on Require tokens or Let apps sign in to use a tunnel.",
    tunnelNone: "None",
    tunnelLoading: "Loading tunnel providers…",
    tunnelLoadFailed: "Could not load tunnel providers: {{message}}",
    tunnelSavedStopped: "Stopped. Opens when MCP Server is enabled.",
    tunnelStarting: "Starting the tunnel…",
    tunnelError: "The tunnel failed: {{message}}",
    tunnelEphemeral:
      "This tunnel's address changes when it restarts. Apps saved with the old address must connect again. For apps you keep, use a tunnel with a fixed address or a public URL.",
    publicUrl: "Public URL",
    publicUrlHint: "Your own HTTPS address that forwards to this host, such as a reverse proxy",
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
    connectHint: "Steps for Claude, ChatGPT, Claude Code, Codex, Cursor, and other apps",
  },
  guides: {
    section: "Setup guides",
    none: "Turn on MCP Server to view setup steps.",
  },
  auth: {
    section: "Authentication",
    bearerTokens: "Require tokens",
    bearerTokensHint: "Each app sends a token you create and gets that token's access",
    signIn: "Let apps sign in",
    signInHint: "Apps open a Paseo sign-in page, and you approve each one",
    lastWayInHint:
      "Required while a tunnel is configured. Turn on the other option or remove the tunnel first.",
    noAuthTitle: "Tokens and sign-in are off",
    noAuthDescription:
      "Every app that can reach an MCP URL gets the default access below. The tokens and sign-ins listed here apply again when you turn either back on.",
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
    revokeMessage: "{{label}} loses access right away.",
    revokeFailed: "Could not revoke: {{message}}",
    createToken: "Create token",
    createTokenHint: "For one app or script, with its own access",
    signedIn: "Signed in",
    createCode: "Create approval code",
    createCodeHint: "Approves one sign-in from its browser page when no Paseo app is nearby",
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
    readHint: "Sees hosts, workspaces, and agents.",
    orchestrateHint: "Also starts agents and sends them prompts.",
    fullHint: "Also creates and archives workspaces and manages schedules.",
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
    title: "Connect an app",
    other: "Other MCP app",
    url: "MCP URL",
    config: "Setup",
    noAuthNotice:
      "Tokens and sign-in are off. Anyone who can reach this URL gets the default access.",
    message: "Message",
    open: "Open {{app}}",
    needsPublic: "{{app}} connects from the internet. Choose a tunnel or set a public URL first.",
    needsSignIn: "{{app}} cannot send a token. Turn on Let apps sign in first.",
    needsHostUpdate: "Update this host so {{app}} can sign in.",
    tokenSteps: {
      openclaw: "Create a token below.\nRun the command below to save Paseo with the token.",
      "claude-code": "Create a token below.\nRun the command below in a terminal.",
      codex:
        "Create a token below.\nRun the commands below in a terminal.\nCodex reads the token from PASEO_MCP_TOKEN when it starts, so set that variable in your shell profile too.",
      cursor: "Create a token below.\nAdd the setup below to ~/.cursor/mcp.json.",
      other:
        "Create a token below.\nAdd a remote MCP server with the MCP URL, and send the token in the Authorization header as Bearer <token>.",
    },
    signInSteps: {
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
    tunnel: "النفق",
    tunnelHint: "يضيف عنوان HTTPS عامًا للتطبيقات التي تعمل في السحابة",
    tunnelRequiresAuth: "فعّل طلب رموز الوصول أو السماح للتطبيقات بتسجيل الدخول لاستخدام نفق.",
    tunnelNone: "لا شيء",
    tunnelLoading: "جارٍ تحميل موفري الأنفاق…",
    tunnelLoadFailed: "تعذّر تحميل موفري الأنفاق: {{message}}",
    tunnelSavedStopped: "متوقف. يفتح عند تفعيل خادم MCP.",
    tunnelStarting: "جارٍ بدء النفق…",
    tunnelError: "فشل النفق: {{message}}",
    tunnelEphemeral:
      "يتغيّر عنوان هذا النفق عند إعادة تشغيله. يجب أن تتصل التطبيقات المحفوظة بالعنوان القديم من جديد. للتطبيقات التي تحتفظ بها، استخدم نفقًا بعنوان ثابت أو عنوان URL عامًا.",
    publicUrl: "عنوان URL العام",
    publicUrlHint: "عنوان HTTPS خاص بك يعيد التوجيه إلى هذا المضيف، مثل وكيل عكسي",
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
    connectHint: "خطوات لـ Claude وChatGPT وClaude Code وCodex وCursor وتطبيقات أخرى",
  },
  guides: {
    section: "أدلة الإعداد",
    none: "شغّل خادم MCP لعرض خطوات الإعداد.",
  },
  auth: {
    section: "المصادقة",
    bearerTokens: "طلب رموز الوصول",
    bearerTokensHint: "يرسل كل تطبيق رمز وصول تنشئه ويحصل على صلاحيات ذلك الرمز",
    signIn: "السماح للتطبيقات بتسجيل الدخول",
    signInHint: "تفتح التطبيقات صفحة تسجيل دخول Paseo، وتوافق أنت على كل منها",
    lastWayInHint: "مطلوب ما دام النفق مُعدًّا. فعّل الخيار الآخر أو أزل النفق أولًا.",
    noAuthTitle: "رموز الوصول وتسجيل الدخول متوقفة",
    noAuthDescription:
      "كل تطبيق يمكنه الوصول إلى عنوان URL لـ MCP يحصل على صلاحية الوصول الافتراضية أدناه. تُطبَّق رموز الوصول وعمليات تسجيل الدخول المدرجة هنا من جديد عند تفعيل أيٍّ منهما.",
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
    revokeMessage: "يفقد {{label}} الوصول فورًا.",
    revokeFailed: "تعذّر إلغاء الوصول: {{message}}",
    createToken: "إنشاء رمز وصول",
    createTokenHint: "لتطبيق أو سكربت واحد، بصلاحياته الخاصة",
    signedIn: "مسجّل الدخول",
    createCode: "إنشاء رمز موافقة",
    createCodeHint:
      "يوافق على تسجيل دخول واحد من صفحته في المتصفح عندما لا يكون تطبيق Paseo قريبًا منك",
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
    readHint: "يرى المضيفين ومساحات العمل والوكلاء.",
    orchestrateHint: "ويبدأ أيضًا الوكلاء ويرسل إليهم التعليمات.",
    fullHint: "وينشئ أيضًا مساحات العمل ويؤرشفها ويدير الجداول الزمنية.",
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
    title: "ربط تطبيق",
    other: "تطبيق MCP آخر",
    url: "عنوان URL لـ MCP",
    config: "الإعداد",
    noAuthNotice:
      "رموز الوصول وتسجيل الدخول متوقفة. أي شخص يصل إلى هذا العنوان يحصل على صلاحيات الوصول الافتراضية.",
    message: "الرسالة",
    open: "افتح {{app}}",
    needsPublic: "يتصل {{app}} من الإنترنت. اختر نفقًا أو عيّن عنوان URL عامًا أولًا.",
    needsSignIn: "لا يمكن لـ {{app}} إرسال رمز وصول. فعّل السماح للتطبيقات بتسجيل الدخول أولًا.",
    needsHostUpdate: "حدّث هذا المضيف ليتمكن {{app}} من تسجيل الدخول.",
    tokenSteps: {
      openclaw: "أنشئ رمز وصول أدناه.\nشغّل الأمر أدناه لحفظ Paseo مع الرمز.",
      "claude-code": "أنشئ رمز وصول أدناه.\nشغّل الأمر أدناه في الطرفية.",
      codex:
        "أنشئ رمز وصول أدناه.\nشغّل الأوامر أدناه في الطرفية.\nيقرأ Codex الرمز من PASEO_MCP_TOKEN عند بدء تشغيله، لذا اضبط هذا المتغير في ملف إعدادات الصدفة أيضًا.",
      cursor: "أنشئ رمز وصول أدناه.\nأضف الإعداد أدناه إلى ~/.cursor/mcp.json.",
      other:
        "أنشئ رمز وصول أدناه.\nأضف خادم MCP بعيدًا باستخدام عنوان MCP، وأرسل الرمز في ترويسة Authorization بالشكل Bearer <token>.",
    },
    signInSteps: {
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
    tunnel: "Túnel",
    tunnelHint: "Añade una dirección HTTPS pública para apps que se ejecutan en la nube",
    tunnelRequiresAuth:
      "Activa Requerir tokens o Permitir que las apps inicien sesión para usar un túnel.",
    tunnelNone: "Ninguno",
    tunnelLoading: "Cargando proveedores de túnel…",
    tunnelLoadFailed: "No se pudieron cargar los proveedores de túnel: {{message}}",
    tunnelSavedStopped: "Detenido. Se abre al activar el servidor MCP.",
    tunnelStarting: "Iniciando el túnel…",
    tunnelError: "El túnel falló: {{message}}",
    tunnelEphemeral:
      "La dirección de este túnel cambia cuando se reinicia. Las apps guardadas con la dirección anterior deben volver a conectarse. Para las apps que vayas a conservar, usa un túnel con dirección fija o una URL pública.",
    publicUrl: "URL pública",
    publicUrlHint: "Tu propia dirección HTTPS que reenvía a este host, como un proxy inverso",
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
    connectHint: "Pasos para Claude, ChatGPT, Claude Code, Codex, Cursor y otras apps",
  },
  guides: {
    section: "Guías de configuración",
    none: "Activa el Servidor MCP para ver los pasos de configuración.",
  },
  auth: {
    section: "Autenticación",
    bearerTokens: "Requerir tokens",
    bearerTokensHint: "Cada app envía un token que creas y recibe el acceso de ese token",
    signIn: "Permitir que las apps inicien sesión",
    signInHint: "Las apps abren una página de inicio de sesión de Paseo y tú apruebas cada una",
    lastWayInHint:
      "Obligatorio mientras haya un túnel configurado. Activa la otra opción o quita el túnel primero.",
    noAuthTitle: "Los tokens y el inicio de sesión están desactivados",
    noAuthDescription:
      "Cualquier app que pueda llegar a una URL de MCP obtiene el acceso predeterminado de abajo. Los tokens y los inicios de sesión de esta lista vuelven a aplicarse cuando activas cualquiera de los dos.",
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
    revokeMessage: "{{label}} pierde el acceso de inmediato.",
    revokeFailed: "No se pudo revocar: {{message}}",
    createToken: "Crear token",
    createTokenHint: "Para una app o script, con su propio acceso",
    signedIn: "Sesión iniciada",
    createCode: "Crear código de aprobación",
    createCodeHint:
      "Aprueba un inicio de sesión desde su página del navegador cuando no tienes una app de Paseo a mano",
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
    readHint: "Ve hosts, workspaces y agentes.",
    orchestrateHint: "Además inicia agentes y les envía prompts.",
    fullHint: "Además crea y archiva workspaces y gestiona programaciones.",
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
    title: "Conectar una app",
    other: "Otra app MCP",
    url: "URL de MCP",
    config: "Configuración",
    noAuthNotice:
      "Los tokens y el inicio de sesión están desactivados. Cualquiera que llegue a esta URL recibe el acceso predeterminado.",
    message: "Mensaje",
    open: "Abrir {{app}}",
    needsPublic:
      "{{app}} se conecta desde internet. Primero elige un túnel o define una URL pública.",
    needsSignIn:
      "{{app}} no puede enviar un token. Primero activa Permitir que las apps inicien sesión.",
    needsHostUpdate: "Actualiza este host para que {{app}} pueda iniciar sesión.",
    tokenSteps: {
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
    tunnel: "Tunnel",
    tunnelHint: "Ajoute une adresse HTTPS publique pour les apps qui tournent dans le cloud",
    tunnelRequiresAuth:
      "Activez Exiger des jetons ou Autoriser les apps à se connecter pour utiliser un tunnel.",
    tunnelNone: "Aucun",
    tunnelLoading: "Chargement des fournisseurs de tunnel…",
    tunnelLoadFailed: "Impossible de charger les fournisseurs de tunnel : {{message}}",
    tunnelSavedStopped: "Arrêté. S’ouvre lorsque le serveur MCP est activé.",
    tunnelStarting: "Démarrage du tunnel…",
    tunnelError: "Le tunnel a échoué : {{message}}",
    tunnelEphemeral:
      "L’adresse de ce tunnel change à chaque redémarrage. Les apps enregistrées avec l’ancienne adresse doivent se reconnecter. Pour les apps que vous gardez, utilisez un tunnel à adresse fixe ou une URL publique.",
    publicUrl: "URL publique",
    publicUrlHint: "Votre propre adresse HTTPS qui redirige vers cet hôte, comme un reverse proxy",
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
    connectHint: "Étapes pour Claude, ChatGPT, Claude Code, Codex, Cursor et d'autres apps",
  },
  guides: {
    section: "Guides de configuration",
    none: "Activez le Serveur MCP pour voir les étapes de configuration.",
  },
  auth: {
    section: "Authentification",
    bearerTokens: "Exiger des jetons",
    bearerTokensHint: "Chaque app envoie un jeton que vous créez et reçoit l'accès de ce jeton",
    signIn: "Autoriser les apps à se connecter",
    signInHint: "Les apps ouvrent une page de connexion Paseo, et vous approuvez chacune",
    lastWayInHint:
      "Obligatoire tant qu'un tunnel est configuré. Activez l'autre option ou retirez d'abord le tunnel.",
    noAuthTitle: "Les jetons et la connexion sont désactivés",
    noAuthDescription:
      "Toute app qui peut joindre une URL MCP obtient l'accès par défaut ci-dessous. Les jetons et connexions listés ici s'appliquent de nouveau quand vous réactivez l'un ou l'autre.",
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
    revokeMessage: "{{label}} perd l'accès immédiatement.",
    revokeFailed: "Impossible de révoquer : {{message}}",
    createToken: "Créer un jeton",
    createTokenHint: "Pour une app ou un script, avec son propre accès",
    signedIn: "Authentifiée",
    createCode: "Créer un code d’approbation",
    createCodeHint:
      "Approuve une connexion depuis sa page de navigateur quand aucune app Paseo n’est à portée de main",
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
    readHint: "Voit les hôtes, les workspaces et les agents.",
    orchestrateHint: "Lance aussi des agents et leur envoie des prompts.",
    fullHint: "Crée et archive aussi des workspaces et gère les planifications.",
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
    title: "Connecter une app",
    other: "Autre app MCP",
    url: "URL MCP",
    config: "Configuration",
    noAuthNotice:
      "Les jetons et la connexion sont désactivés. Quiconque peut joindre cette URL reçoit l'accès par défaut.",
    message: "Message",
    open: "Ouvrir {{app}}",
    needsPublic:
      "{{app}} se connecte depuis Internet. Choisissez d’abord un tunnel ou définissez une URL publique.",
    needsSignIn:
      "{{app}} ne peut pas envoyer de jeton. Activez d'abord Autoriser les apps à se connecter.",
    needsHostUpdate: "Mettez à jour cet hôte pour que {{app}} puisse se connecter.",
    tokenSteps: {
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
    tunnel: "トンネル",
    tunnelHint: "クラウドで動作するアプリ用に公開 HTTPS アドレスを追加します",
    tunnelRequiresAuth:
      "トンネルを使うには「トークンを必須にする」か「アプリのサインインを許可」をオンにしてください。",
    tunnelNone: "なし",
    tunnelLoading: "トンネルプロバイダーを読み込み中…",
    tunnelLoadFailed: "トンネルプロバイダーを読み込めませんでした: {{message}}",
    tunnelSavedStopped: "停止中。MCP サーバーを有効にすると開きます。",
    tunnelStarting: "トンネルを開始しています…",
    tunnelError: "トンネルでエラーが発生しました: {{message}}",
    tunnelEphemeral:
      "このトンネルのアドレスは再起動するたびに変わります。古いアドレスで保存したアプリは再接続が必要です。継続して使うアプリには、固定アドレスのトンネルか公開 URL を使ってください。",
    publicUrl: "公開 URL",
    publicUrlHint: "このホストに転送する独自の HTTPS アドレス（リバースプロキシなど）",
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
    connectHint: "Claude、ChatGPT、Claude Code、Codex、Cursor、その他のアプリの手順",
  },
  guides: {
    section: "セットアップガイド",
    none: "セットアップ手順を見るには MCP サーバーをオンにしてください。",
  },
  auth: {
    section: "認証",
    bearerTokens: "トークンを必須にする",
    bearerTokensHint: "各アプリは作成したトークンを送信し、そのトークンのアクセス権を受け取ります",
    signIn: "アプリのサインインを許可",
    signInHint: "アプリは Paseo のサインインページを開き、あなたが 1 つずつ承認します",
    lastWayInHint:
      "トンネルの設定中は必須です。先にもう一方をオンにするか、トンネルを外してください。",
    noAuthTitle: "トークンとサインインはオフです",
    noAuthDescription:
      "MCP URL に到達できるすべてのアプリに、下の既定のアクセス権が与えられます。どちらかをオンに戻すと、ここに表示されているトークンとサインインが再び適用されます。",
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
    revokeMessage: "{{label}} はすぐにアクセスを失います。",
    revokeFailed: "取り消せませんでした: {{message}}",
    createToken: "トークンを作成",
    createTokenHint: "1 つのアプリやスクリプト用。それぞれ独自のアクセス権を持ちます",
    signedIn: "サインイン済み",
    createCode: "承認コードを作成",
    createCodeHint:
      "Paseo アプリが手元にないとき、ブラウザーのページからのサインインを 1 回承認します",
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
    readHint: "ホスト、ワークスペース、エージェントを表示できます。",
    orchestrateHint: "さらにエージェントを起動し、プロンプトを送信できます。",
    fullHint: "さらにワークスペースの作成・アーカイブとスケジュールの管理ができます。",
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
    title: "アプリを接続",
    other: "その他の MCP アプリ",
    url: "MCP URL",
    config: "セットアップ",
    noAuthNotice:
      "トークンとサインインはオフです。この URL に到達できる人は誰でもデフォルトのアクセス権を受け取ります。",
    message: "メッセージ",
    open: "{{app}} を開く",
    needsPublic:
      "{{app}} はインターネット経由で接続します。先にトンネルを選ぶか、公開 URL を設定してください。",
    needsSignIn:
      "{{app}} はトークンを送れません。先に「アプリのサインインを許可」をオンにしてください。",
    needsHostUpdate: "{{app}} がサインインできるように、このホストを更新してください。",
    tokenSteps: {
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
    tunnel: "터널",
    tunnelHint: "클라우드에서 실행되는 앱을 위한 공개 HTTPS 주소를 추가합니다",
    tunnelRequiresAuth: "터널을 사용하려면 토큰 필요 또는 앱 로그인 허용을 켜세요.",
    tunnelNone: "없음",
    tunnelLoading: "터널 공급자 불러오는 중…",
    tunnelLoadFailed: "터널 공급자를 불러오지 못했습니다: {{message}}",
    tunnelSavedStopped: "중지됨. MCP 서버를 켜면 열립니다.",
    tunnelStarting: "터널을 시작하는 중…",
    tunnelError: "터널 오류: {{message}}",
    tunnelEphemeral:
      "이 터널의 주소는 다시 시작할 때마다 바뀝니다. 이전 주소로 저장한 앱은 다시 연결해야 합니다. 계속 사용할 앱에는 고정 주소 터널이나 공개 URL을 사용하세요.",
    publicUrl: "공개 URL",
    publicUrlHint: "이 호스트로 전달하는 직접 운영하는 HTTPS 주소입니다(예: 리버스 프록시)",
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
    connectHint: "Claude, ChatGPT, Claude Code, Codex, Cursor 및 기타 앱 설정 단계",
  },
  guides: {
    section: "설정 가이드",
    none: "설정 단계를 보려면 MCP 서버를 켜세요.",
  },
  auth: {
    section: "인증",
    bearerTokens: "토큰 필요",
    bearerTokensHint: "각 앱은 직접 만든 토큰을 보내고 그 토큰의 접근 권한을 받습니다",
    signIn: "앱 로그인 허용",
    signInHint: "앱이 Paseo 로그인 페이지를 열면 하나씩 승인합니다",
    lastWayInHint: "터널이 설정된 동안 필수입니다. 먼저 다른 옵션을 켜거나 터널을 해제하세요.",
    noAuthTitle: "토큰과 로그인이 꺼져 있습니다",
    noAuthDescription:
      "MCP URL에 접근할 수 있는 모든 앱이 아래 기본 접근 권한을 받습니다. 둘 중 하나를 다시 켜면 여기에 나열된 토큰과 로그인이 다시 적용됩니다.",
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
    revokeMessage: "{{label}}은(는) 즉시 접근 권한을 잃습니다.",
    revokeFailed: "접근을 취소하지 못했습니다: {{message}}",
    createToken: "토큰 만들기",
    createTokenHint: "하나의 앱이나 스크립트용이며, 고유한 접근 권한을 가집니다",
    signedIn: "로그인됨",
    createCode: "승인 코드 만들기",
    createCodeHint: "가까이에 Paseo 앱이 없을 때 브라우저 페이지에서 로그인 한 번을 승인합니다",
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
    readHint: "호스트, 워크스페이스, 에이전트를 봅니다.",
    orchestrateHint: "에이전트를 시작하고 프롬프트도 보냅니다.",
    fullHint: "워크스페이스를 만들고 보관하며 일정도 관리합니다.",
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
    title: "앱 연결",
    other: "기타 MCP 앱",
    url: "MCP URL",
    config: "설정",
    noAuthNotice:
      "토큰과 로그인이 꺼져 있습니다. 이 URL에 연결할 수 있는 누구나 기본 접근 권한을 받습니다.",
    message: "메시지",
    open: "{{app}} 열기",
    needsPublic:
      "{{app}}은(는) 인터넷을 통해 연결합니다. 먼저 터널을 선택하거나 공개 URL을 설정하세요.",
    needsSignIn: "{{app}}은(는) 토큰을 보낼 수 없습니다. 먼저 앱 로그인 허용을 켜세요.",
    needsHostUpdate: "{{app}}이(가) 로그인할 수 있도록 이 호스트를 업데이트하세요.",
    tokenSteps: {
      openclaw: "아래에서 토큰을 만듭니다.\n아래 명령을 실행해 토큰과 함께 Paseo를 저장합니다.",
      "claude-code": "아래에서 토큰을 만드세요.\n아래 명령을 터미널에서 실행하세요.",
      codex:
        "아래에서 토큰을 만듭니다.\n아래 명령을 터미널에서 실행합니다.\nCodex는 시작할 때 PASEO_MCP_TOKEN에서 토큰을 읽으므로 셸 프로필에도 이 변수를 설정하세요.",
      cursor: "아래에서 토큰을 만드세요.\n아래 설정을 ~/.cursor/mcp.json에 추가하세요.",
      other:
        "아래에서 토큰을 만듭니다.\nMCP URL로 원격 MCP 서버를 추가하고 Authorization 헤더에 Bearer <token> 형식으로 토큰을 보냅니다.",
    },
    signInSteps: {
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
    tunnel: "Túnel",
    tunnelHint: "Adiciona um endereço HTTPS público para apps que rodam na nuvem",
    tunnelRequiresAuth: "Ative Exigir tokens ou Permitir login de apps para usar um túnel.",
    tunnelNone: "Nenhum",
    tunnelLoading: "Carregando provedores de túnel…",
    tunnelLoadFailed: "Não foi possível carregar os provedores de túnel: {{message}}",
    tunnelSavedStopped: "Parado. Abre quando o servidor MCP é ativado.",
    tunnelStarting: "Iniciando o túnel…",
    tunnelError: "O túnel falhou: {{message}}",
    tunnelEphemeral:
      "O endereço deste túnel muda quando ele reinicia. Apps salvos com o endereço antigo precisam se conectar de novo. Para apps que você vai manter, use um túnel com endereço fixo ou uma URL pública.",
    publicUrl: "URL pública",
    publicUrlHint: "Seu próprio endereço HTTPS que encaminha para este host, como um proxy reverso",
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
    connectHint: "Passos para Claude, ChatGPT, Claude Code, Codex, Cursor e outros apps",
  },
  guides: {
    section: "Guias de configuração",
    none: "Ative o Servidor MCP para ver os passos de configuração.",
  },
  auth: {
    section: "Autenticação",
    bearerTokens: "Exigir tokens",
    bearerTokensHint: "Cada app envia um token que você cria e recebe o acesso desse token",
    signIn: "Permitir login de apps",
    signInHint: "Os apps abrem uma página de login do Paseo, e você aprova cada um",
    lastWayInHint:
      "Obrigatório enquanto houver um túnel configurado. Ative a outra opção ou remova o túnel primeiro.",
    noAuthTitle: "Os tokens e o login estão desativados",
    noAuthDescription:
      "Todo app que alcança uma URL do MCP recebe o acesso padrão abaixo. Os tokens e logins listados aqui voltam a valer quando você ativa qualquer um dos dois.",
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
    revokeMessage: "{{label}} perde o acesso imediatamente.",
    revokeFailed: "Não foi possível revogar: {{message}}",
    createToken: "Criar token",
    createTokenHint: "Para um app ou script, com acesso próprio",
    signedIn: "Com login",
    createCode: "Criar código de aprovação",
    createCodeHint:
      "Aprova um login pela página dele no navegador quando nenhum app do Paseo estiver por perto",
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
    readHint: "Vê hosts, workspaces e agentes.",
    orchestrateHint: "Também inicia agentes e envia prompts para eles.",
    fullHint: "Também cria e arquiva workspaces e gerencia agendamentos.",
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
    title: "Conectar um app",
    other: "Outro app MCP",
    url: "URL do MCP",
    config: "Configuração",
    noAuthNotice:
      "Os tokens e o login estão desativados. Qualquer pessoa que alcance esta URL recebe o acesso padrão.",
    message: "Mensagem",
    open: "Abrir {{app}}",
    needsPublic:
      "{{app}} se conecta pela internet. Primeiro escolha um túnel ou defina uma URL pública.",
    needsSignIn: "{{app}} não consegue enviar um token. Primeiro ative Permitir login de apps.",
    needsHostUpdate: "Atualize este host para que {{app}} possa fazer login.",
    tokenSteps: {
      openclaw: "Crie um token abaixo.\nExecute o comando abaixo para salvar o Paseo com o token.",
      "claude-code": "Crie um token abaixo.\nExecute o comando abaixo em um terminal.",
      codex:
        "Crie um token abaixo.\nExecute os comandos abaixo em um terminal.\nO Codex lê o token de PASEO_MCP_TOKEN ao iniciar, então defina essa variável também no perfil do seu shell.",
      cursor: "Crie um token abaixo.\nAdicione a configuração abaixo em ~/.cursor/mcp.json.",
      other:
        "Crie um token abaixo.\nAdicione um servidor MCP remoto com a URL de MCP e envie o token no cabeçalho Authorization como Bearer <token>.",
    },
    signInSteps: {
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
    tunnel: "Туннель",
    tunnelHint: "Добавляет публичный HTTPS-адрес для приложений, работающих в облаке",
    tunnelRequiresAuth:
      "Включите «Требовать токены» или «Разрешить вход приложениям», чтобы использовать туннель.",
    tunnelNone: "Нет",
    tunnelLoading: "Загрузка провайдеров туннелей…",
    tunnelLoadFailed: "Не удалось загрузить провайдеров туннелей: {{message}}",
    tunnelSavedStopped: "Остановлен. Откроется при включении MCP-сервера.",
    tunnelStarting: "Запуск туннеля…",
    tunnelError: "Ошибка туннеля: {{message}}",
    tunnelEphemeral:
      "Адрес этого туннеля меняется при перезапуске. Приложениям, сохранённым со старым адресом, нужно подключиться заново. Для постоянных приложений используйте туннель с фиксированным адресом или публичный URL.",
    publicUrl: "Публичный URL",
    publicUrlHint:
      "Ваш собственный HTTPS-адрес, который перенаправляет на этот хост, например обратный прокси",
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
    connectHint: "Шаги для Claude, ChatGPT, Claude Code, Codex, Cursor и других приложений",
  },
  guides: {
    section: "Инструкции по настройке",
    none: "Включите MCP-сервер, чтобы увидеть инструкции по настройке.",
  },
  auth: {
    section: "Аутентификация",
    bearerTokens: "Требовать токены",
    bearerTokensHint:
      "Каждое приложение отправляет созданный вами токен и получает доступ этого токена",
    signIn: "Разрешить вход приложениям",
    signInHint: "Приложения открывают страницу входа Paseo, а вы подтверждаете каждое",
    lastWayInHint:
      "Обязательно, пока настроен туннель. Сначала включите другой вариант или уберите туннель.",
    noAuthTitle: "Токены и вход выключены",
    noAuthDescription:
      "Любое приложение, которое может обратиться к URL MCP, получает доступ по умолчанию ниже. Токены и входы из этого списка снова начнут действовать, когда вы включите любой из вариантов.",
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
    revokeMessage: "{{label}} сразу теряет доступ.",
    revokeFailed: "Не удалось отозвать доступ: {{message}}",
    createToken: "Создать токен",
    createTokenHint: "Для одного приложения или скрипта, со своим доступом",
    signedIn: "Вход выполнен",
    createCode: "Создать код подтверждения",
    createCodeHint:
      "Подтверждает один вход со страницы в браузере, когда приложения Paseo нет под рукой",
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
    readHint: "Видит хосты, рабочие пространства и агентов.",
    orchestrateHint: "Также запускает агентов и отправляет им промпты.",
    fullHint: "Также создаёт и архивирует рабочие пространства и управляет расписаниями.",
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
    title: "Подключить приложение",
    other: "Другое MCP-приложение",
    url: "URL MCP",
    config: "Настройка",
    noAuthNotice:
      "Токены и вход выключены. Любой, кто может обратиться к этому URL, получает доступ по умолчанию.",
    message: "Сообщение",
    open: "Открыть {{app}}",
    needsPublic:
      "{{app}} подключается из интернета. Сначала выберите туннель или задайте публичный URL.",
    needsSignIn: "{{app}} не может передать токен. Сначала включите «Разрешить вход приложениям».",
    needsHostUpdate: "Обновите этот хост, чтобы {{app}} мог войти.",
    tokenSteps: {
      openclaw: "Создайте токен ниже.\nВыполните команду ниже, чтобы сохранить Paseo с токеном.",
      "claude-code": "Создайте токен ниже.\nВыполните команду ниже в терминале.",
      codex:
        "Создайте токен ниже.\nВыполните команды ниже в терминале.\nCodex читает токен из PASEO_MCP_TOKEN при запуске, поэтому задайте эту переменную и в профиле оболочки.",
      cursor: "Создайте токен ниже.\nДобавьте настройку ниже в ~/.cursor/mcp.json.",
      other:
        "Создайте токен ниже.\nДобавьте удалённый MCP-сервер с URL MCP и отправляйте токен в заголовке Authorization в виде Bearer <token>.",
    },
    signInSteps: {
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
    tunnel: "隧道",
    tunnelHint: "为在云端运行的应用添加公共 HTTPS 地址",
    tunnelRequiresAuth: "开启「要求令牌」或「允许应用登录」后才能使用隧道。",
    tunnelNone: "无",
    tunnelLoading: "正在加载隧道提供商…",
    tunnelLoadFailed: "无法加载隧道提供商：{{message}}",
    tunnelSavedStopped: "已停止。启用 MCP 服务器后打开。",
    tunnelStarting: "正在启动隧道…",
    tunnelError: "隧道失败：{{message}}",
    tunnelEphemeral:
      "此隧道的地址在重启后会改变。用旧地址保存的应用需要重新连接。对于长期使用的应用，请使用固定地址的隧道或公共 URL。",
    publicUrl: "公共 URL",
    publicUrlHint: "你自己的 HTTPS 地址，转发到此主机，例如反向代理",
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
    connectHint: "Claude、ChatGPT、Claude Code、Codex、Cursor 和其他应用的步骤",
  },
  guides: {
    section: "设置指南",
    none: "开启 MCP 服务器以查看设置步骤。",
  },
  auth: {
    section: "身份验证",
    bearerTokens: "要求令牌",
    bearerTokensHint: "每个应用发送你创建的令牌，并获得该令牌的访问权限",
    signIn: "允许应用登录",
    signInHint: "应用会打开 Paseo 登录页面，由你逐个批准",
    lastWayInHint: "配置隧道时必须开启。请先开启另一项或移除隧道。",
    noAuthTitle: "令牌和登录已关闭",
    noAuthDescription:
      "任何能访问 MCP URL 的应用都会获得下方的默认访问权限。重新开启任一项后，这里列出的令牌和登录会再次生效。",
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
    revokeMessage: "{{label}} 会立即失去访问权限。",
    revokeFailed: "无法撤销：{{message}}",
    createToken: "创建令牌",
    createTokenHint: "用于一个应用或脚本，拥有独立的访问权限",
    signedIn: "已登录",
    createCode: "创建批准码",
    createCodeHint: "身边没有 Paseo 应用时，可在登录的浏览器页面上批准一次登录",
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
    readHint: "可查看主机、工作区和智能体。",
    orchestrateHint: "还可以启动智能体并向其发送提示词。",
    fullHint: "还可以创建和归档工作区，并管理计划任务。",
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
    title: "连接应用",
    other: "其他 MCP 应用",
    url: "MCP URL",
    config: "配置",
    noAuthNotice: "令牌和登录已关闭。任何能访问此 URL 的人都会获得默认访问权限。",
    message: "消息",
    open: "打开 {{app}}",
    needsPublic: "{{app}} 通过互联网连接。请先选择隧道或设置公共 URL。",
    needsSignIn: "{{app}} 无法发送令牌。请先开启「允许应用登录」。",
    needsHostUpdate: "请更新此主机，以便 {{app}} 可以登录。",
    tokenSteps: {
      openclaw: "在下方创建令牌。\n运行下方命令，带令牌保存 Paseo。",
      "claude-code": "在下方创建令牌。\n在终端中运行下方命令。",
      codex:
        "在下方创建令牌。\n在终端中运行下方命令。\nCodex 启动时从 PASEO_MCP_TOKEN 读取令牌，因此也请在 shell 配置文件中设置该变量。",
      cursor: "在下方创建令牌。\n将下方配置添加到 ~/.cursor/mcp.json。",
      other:
        "在下方创建令牌。\n使用 MCP URL 添加远程 MCP 服务器，并在 Authorization 请求头中以 Bearer <token> 发送令牌。",
    },
    signInSteps: {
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
