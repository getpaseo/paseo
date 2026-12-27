import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsDetailRow } from "@/components/settings";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ICON_SIZE } from "@/styles/theme";
import { isIOS } from "@/constants/platform";
import { getAddHostCapabilities } from "./capabilities";
import { ADD_HOST_METHOD_PRESENTATION } from "./method-presentation";
import { addHostMenuMethods, type AddHostMenu, type AddHostMethod } from "./model";

const MENU_TITLE_KEYS: Record<AddHostMenu, string> = {
  all: "pairing.connectionMethods.title",
  manual: "pairing.connectionMethods.manual.title",
};

const METHOD_TEST_IDS: Record<AddHostMethod, string> = {
  direct: "add-host-method-direct",
  ssh: "add-host-method-remote-ssh",
  scan: "add-host-method-scan-qr",
  link: "add-host-method-pair-link",
};

const METHOD_ICONS = {
  direct: withUnistyles(ADD_HOST_METHOD_PRESENTATION.direct.icon, mutedIconColorMapping),
  ssh: withUnistyles(ADD_HOST_METHOD_PRESENTATION.ssh.icon, mutedIconColorMapping),
  scan: withUnistyles(ADD_HOST_METHOD_PRESENTATION.scan.icon, mutedIconColorMapping),
  link: withUnistyles(ADD_HOST_METHOD_PRESENTATION.link.icon, mutedIconColorMapping),
};

export interface AddHostMethodModalProps {
  menu: AddHostMenu;
  visible: boolean;
  onClose: () => void;
  onChoose: (method: AddHostMethod) => void;
}

export function AddHostMethodModal({ menu, visible, onClose, onChoose }: AddHostMethodModalProps) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t(MENU_TITLE_KEYS[menu]) }), [menu, t]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      testID="add-host-method-modal"
    >
      <SettingsCard leadingIcons>
        {addHostMenuMethods(menu, getAddHostCapabilities()).map((method) => (
          <MethodRow key={method} method={method} onChoose={onChoose} />
        ))}
      </SettingsCard>
    </AdaptiveModalSheet>
  );
}

function MethodRow({
  method,
  onChoose,
}: {
  method: AddHostMethod;
  onChoose: (method: AddHostMethod) => void;
}) {
  const { t } = useTranslation();
  const choose = useCallback(() => onChoose(method), [method, onChoose]);
  const { titleKey, descriptionKey } = ADD_HOST_METHOD_PRESENTATION[method];
  const Icon = METHOD_ICONS[method];
  const leading = useMemo(() => <Icon size={isIOS ? ICON_SIZE.lg : ICON_SIZE.md} />, [Icon]);
  return (
    <SettingsDetailRow
      label={t(titleKey)}
      hint={t(descriptionKey)}
      leading={leading}
      onPress={choose}
      testID={METHOD_TEST_IDS[method]}
    />
  );
}
