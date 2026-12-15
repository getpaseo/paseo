import Heart from "lucide-react-native/icons/heart";
import type { TFunction } from "i18next";
import { useCallback, useMemo } from "react";
import Svg, { Path } from "react-native-svg";
import { withUnistyles } from "react-native-unistyles";
import {
  KNOWN_PLUGIN_FUNDING_PLATFORMS,
  type KnownPluginFundingPlatform,
  type ResolvedPluginFundingLink,
} from "@getpaseo/protocol/plugin-registry";
import { Button } from "@/components/ui/button";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { openExternalUrl } from "@/utils/open-external-url";
import {
  FUNDING_ICON_SPECS,
  fundingBrandPalette,
  galleryFundingButtonLabel,
} from "./funding-brand";

interface FundingThemeProps {
  surfaceBackground?: string;
  surfaceBorder?: string;
  iconColor: string;
}

const PLATFORM_THEME_MAPPINGS: Record<
  KnownPluginFundingPlatform,
  (theme: Theme) => FundingThemeProps
> = Object.fromEntries(
  KNOWN_PLUGIN_FUNDING_PLATFORMS.map((platform) => [
    platform,
    (theme: Theme) => {
      const palette = fundingBrandPalette(platform, theme.colorScheme);
      return {
        surfaceBackground: palette.background,
        surfaceBorder: palette.border,
        iconColor: palette.icon,
      };
    },
  ]),
) as Record<KnownPluginFundingPlatform, (theme: Theme) => FundingThemeProps>;

const GENERIC_THEME_MAPPING = (theme: Theme): FundingThemeProps => ({
  surfaceBackground: undefined,
  surfaceBorder: undefined,
  iconColor: theme.colors.statusDanger,
});

function FundingPlatformMark({
  platform,
  size = 14,
  color,
}: {
  platform?: KnownPluginFundingPlatform;
  size?: number;
  color: string;
}) {
  if (!platform) {
    return <Heart size={size} color={color} />;
  }
  const spec = FUNDING_ICON_SPECS[platform];
  return (
    <Svg width={size} height={size} viewBox={spec.viewBox} fill={color}>
      <Path d={spec.primary} />
      {spec.secondary ? <Path d={spec.secondary} opacity={0.55} /> : null}
    </Svg>
  );
}

interface FundingButtonInnerProps extends FundingThemeProps {
  url: string;
  platform?: KnownPluginFundingPlatform;
  label: string;
}

function FundingButtonInner({
  url,
  platform,
  label,
  surfaceBackground,
  surfaceBorder,
  iconColor,
}: FundingButtonInnerProps) {
  const open = useCallback(() => {
    void openExternalUrl(url);
  }, [url]);

  const buttonStyle = useMemo(
    () =>
      surfaceBackground && surfaceBorder
        ? inlineUnistylesStyle({
            backgroundColor: surfaceBackground,
            borderColor: surfaceBorder,
          })
        : undefined,
    [surfaceBackground, surfaceBorder],
  );

  const leftIcon = useMemo(
    () => <FundingPlatformMark platform={platform} size={14} color={iconColor} />,
    [platform, iconColor],
  );

  return (
    <Button
      variant="outline"
      onPress={open}
      numberOfLines={1}
      style={buttonStyle}
      testID={`funding-button-${platform ?? "custom"}`}
      leftIcon={leftIcon}
    >
      {label}
    </Button>
  );
}

const ThemedFundingButton = withUnistyles(FundingButtonInner);

export function FundingButton({ entry, t }: { entry: ResolvedPluginFundingLink; t: TFunction }) {
  const mapping = entry.platform ? PLATFORM_THEME_MAPPINGS[entry.platform] : GENERIC_THEME_MAPPING;

  return (
    <ThemedFundingButton
      url={entry.url}
      platform={entry.platform}
      label={galleryFundingButtonLabel(entry, t)}
      uniProps={mapping}
    />
  );
}
