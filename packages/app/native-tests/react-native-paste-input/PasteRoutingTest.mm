// Runs the patched PasteInputModule.mm against an in-memory Fabric that recycles native views the way
// iOS does. Compiled and run by scripts/postinstall-patches.test.mjs.
#import "PasteInputModule.h"
#import "UIPasteboard+GetImageInfo.h"

@implementation RCTSurfacePresenterBridgeAdapter
@end
@implementation RCTBridge
@end
@implementation RCTRootViewFactory
@end

@implementation RCTEventEmitter
- (instancetype)init
{
  if (self = [super init]) {
    _sentEvents = [NSMutableArray new];
  }
  return self;
}
- (void)addListener:(NSString *)eventName
{
}
- (void)sendEventWithName:(NSString *)name body:(id)body
{
  [self.sentEvents addObject:@{@"name" : name, @"body" : body}];
}
@end

// The clipboard always holds one image, and the machine's own clipboard is never read.
@implementation UIPasteboard (GetImageInfo)
- (NSArray<NSDictionary *> *)getCopiedFiles
{
  return @[ @{@"fileName" : @"screenshot.png"} ];
}
@end

/** Stands in for RCTUITextView and counts pastes that reach the system handler. */
@interface BackingTextView : UITextView
@property (nonatomic) NSInteger systemPastes;
@end
@implementation BackingTextView
- (void)paste:(id)sender
{
  self.systemPastes += 1;
}
@end

/** Fabric's mounted views. An unmounted input keeps its text view and serves the next mount. */
@interface InMemoryFabric : NSObject
@end
@implementation InMemoryFabric {
  NSMutableDictionary<NSNumber *, UIView *> *_mounted;
  NSMutableArray<UIView *> *_recyclePool;
}
- (instancetype)init
{
  if (self = [super init]) {
    _mounted = [NSMutableDictionary new];
    _recyclePool = [NSMutableArray new];
  }
  return self;
}
// The module walks host -> presenter -> mounting manager -> registry. This object is all four.
- (id)surfacePresenter
{
  return self;
}
- (id)mountingManager
{
  return self;
}
- (id)componentViewRegistry
{
  return self;
}
- (UIView *)findComponentViewWithTag:(NSInteger)tag
{
  return _mounted[@(tag)];
}
- (BackingTextView *)mountInput:(NSInteger)tag
{
  UIView *component = _recyclePool.lastObject;
  if (component) {
    [_recyclePool removeLastObject];
  } else {
    component = [UIView new];
    [component addSubview:[BackingTextView new]];
  }
  component.tag = tag;
  _mounted[@(tag)] = component;
  return component.subviews.firstObject;
}
- (void)unmountInput:(NSInteger)tag
{
  UIView *component = _mounted[@(tag)];
  [_mounted removeObjectForKey:@(tag)];
  component.tag = 0;
  [_recyclePool addObject:component];
}
@end

static const NSInteger kChatA = 11;
static const NSInteger kChatB = 22;
static const NSInteger kPlainInput = 33;

static InMemoryFabric *fabric;
static PasteInputModule *module;
static int failures = 0;

static void startApp()
{
  fabric = [InMemoryFabric new];
  RCTRootViewFactory *factory = [RCTRootViewFactory new];
  factory.reactHost = fabric;
  [PasteInputModule setup:factory];
  module = [PasteInputModule new];
}

static NSString *nativeID(NSInteger tag)
{
  return [NSString stringWithFormat:@"PasteInput_%ld", (long)tag];
}

/** The module does its work in blocks on the main queue. */
static void settle()
{
  __block BOOL drained = NO;
  dispatch_async(dispatch_get_main_queue(), ^{
    drained = YES;
  });
  while (!drained) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1, true);
  }
}

static void registerInput(NSInteger tag)
{
  JS::NativePasteInputModule::PasteInputConfig config;
  [module registerTextInput:nativeID(tag) config:config];
  settle();
}

static void unregisterInput(NSInteger tag)
{
  [module unregisterTextInput:nativeID(tag)];
  settle();
}

/** The chats that received the pasted image, oldest first. */
static NSArray<NSString *> *imageRecipients()
{
  NSMutableArray *recipients = [NSMutableArray new];
  for (NSDictionary *event in module.sentEvents) {
    [recipients addObject:event[@"body"][@"nativeID"]];
  }
  return recipients;
}

static void expectRecipients(const char *scenario, NSArray<NSString *> *expected)
{
  NSArray<NSString *> *actual = imageRecipients();
  if ([actual isEqualToArray:expected]) {
    return;
  }
  failures += 1;
  fprintf(stderr, "%s: expected images in [%s], got [%s]\n", scenario,
          [expected componentsJoinedByString:@", "].UTF8String,
          [actual componentsJoinedByString:@", "].UTF8String);
}

static void newChatReceivesImageAfterAnotherChatIsHidden()
{
  startApp();
  [fabric mountInput:kChatA];
  registerInput(kChatA);
  // A hidden tab stays mounted in React, so chat A never unregisters.
  [fabric unmountInput:kChatA];
  BackingTextView *chatB = [fabric mountInput:kChatB];
  registerInput(kChatB);

  [chatB paste:nil];

  expectRecipients("new chat after hiding another", @[ nativeID(kChatB) ]);
}

static void closingHiddenChatKeepsPasteInTheOpenChat()
{
  startApp();
  [fabric mountInput:kChatA];
  registerInput(kChatA);
  [fabric unmountInput:kChatA];
  BackingTextView *chatB = [fabric mountInput:kChatB];
  registerInput(kChatB);
  unregisterInput(kChatA);

  [chatB paste:nil];

  expectRecipients("open chat after closing a hidden one", @[ nativeID(kChatB) ]);
}

static void reshownChatReceivesImageOnceItRegistersAgain()
{
  startApp();
  [fabric mountInput:kChatA];
  registerInput(kChatA);
  [fabric unmountInput:kChatA];
  BackingTextView *chatB = [fabric mountInput:kChatB];
  registerInput(kChatB);
  BackingTextView *chatA = [fabric mountInput:kChatA];
  // The JS component registers again when the input gains focus.
  registerInput(kChatA);

  [chatA paste:nil];
  [chatB paste:nil];

  expectRecipients("reshown chat, then the other", @[ nativeID(kChatA), nativeID(kChatB) ]);
}

static void plainInputOnRecycledViewUsesSystemPaste()
{
  startApp();
  [fabric mountInput:kChatA];
  registerInput(kChatA);
  [fabric unmountInput:kChatA];
  BackingTextView *plainInput = [fabric mountInput:kPlainInput];

  [plainInput paste:nil];

  expectRecipients("plain input", @[]);
  if (plainInput.systemPastes != 1) {
    failures += 1;
    fprintf(stderr, "plain input: expected 1 system paste, got %ld\n", (long)plainInput.systemPastes);
  }
}

int main(void)
{
  @autoreleasepool {
    newChatReceivesImageAfterAnotherChatIsHidden();
    closingHiddenChatKeepsPasteInTheOpenChat();
    reshownChatReceivesImageOnceItRegistersAgain();
    plainInputOnRecycledViewUsesSystemPaste();
  }
  return failures == 0 ? 0 : 1;
}
