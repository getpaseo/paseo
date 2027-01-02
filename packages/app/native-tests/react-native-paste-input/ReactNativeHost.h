// In-memory React Native host for PasteRoutingTest. It declares the few React Native types that the
// library's PasteInputModule.mm uses, so the shipped module compiles without the React Native pods.
#pragma once

#import <UIKit/UIKit.h>

#include <memory>
#include <optional>

#define RCT_EXPORT_MODULE()

@class RCTSurfacePresenter;

@interface RCTSurfacePresenterBridgeAdapter : NSObject
@property (nonatomic, strong) RCTSurfacePresenter *surfacePresenter;
@end

@interface RCTBridge : NSObject
@property (nonatomic, strong) RCTSurfacePresenterBridgeAdapter *surfacePresenter;
@end

@interface RCTRootViewFactory : NSObject
@property (nonatomic, strong) id reactHost;
@end

/** Keeps every emitted event, in order. */
@interface RCTEventEmitter : NSObject
@property (nonatomic, strong) RCTBridge *bridge;
@property (nonatomic, readonly) NSMutableArray<NSDictionary *> *sentEvents;
- (void)addListener:(NSString *)eventName;
- (void)sendEventWithName:(NSString *)name body:(id)body;
@end

namespace JS {
namespace NativePasteInputModule {
struct PasteInputConfig {
  std::optional<bool> disableCopyPaste() const { return std::nullopt; }
  NSString *smartPunctuation() const { return nil; }
};
} // namespace NativePasteInputModule
} // namespace JS

@protocol NativePasteInputModuleSpec <NSObject>
- (void)registerTextInput:(NSString *)nativeID
                   config:(JS::NativePasteInputModule::PasteInputConfig &)config;
- (void)unregisterTextInput:(NSString *)nativeID;
@end

namespace facebook {
namespace react {
struct TurboModule {
  virtual ~TurboModule() = default;
};
struct ObjCTurboModule : TurboModule {
  struct InitParams {};
};
struct NativePasteInputModuleSpecJSI : TurboModule {
  explicit NativePasteInputModuleSpecJSI(const ObjCTurboModule::InitParams &) {}
};
} // namespace react
} // namespace facebook
