import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Heading } from "@astryxdesign/core/Heading";
import { Text } from "@astryxdesign/core/Text";
import { Badge } from "@astryxdesign/core/Badge";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Card } from "@astryxdesign/core/Card";
export function Smoke() {
  return (
    <VStack gap={4} padding={8}>
      <Heading level={1} type="display-1">
        Text one number.
      </Heading>
      <Text type="large" color="secondary">
        Body large in Funnel Sans $34.47
      </Text>
      <HStack gap={2}>
        <Button variant="primary" label="Join the waitlist" size="lg" />
        <Button label="Secondary" size="lg" />
        <Button variant="ghost" label="Ghost" size="lg" />
      </HStack>
      <HStack gap={2}>
        <Badge label="Coming soon" />
        <Badge variant="success" label="Delivered" />
        <Badge variant="error" label="Failed" />
      </HStack>
      <Card padding={4} width={420}>
        <VStack gap={3}>
          <SegmentedControl label="I am" value="h" onChange={() => {}}>
            <SegmentedControlItem value="h" label="Household" />
            <SegmentedControlItem value="v" label="Store or trade" />
          </SegmentedControl>
          <TextInput label="Your name" value="" onChange={() => {}} placeholder="Adaeze Okafor" />
          <TextInput
            label="Email or phone"
            value="ada@"
            onChange={() => {}}
            status={{ type: "error", message: "Check the email." }}
          />
          <CheckboxInput
            label="Yes, email or text me about the launch"
            value={false}
            onChange={() => {}}
          />
        </VStack>
      </Card>
    </VStack>
  );
}
