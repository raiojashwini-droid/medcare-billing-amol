-- AlterTable
ALTER TABLE `service_lines` ADD COLUMN `appointment_id` VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
    ADD COLUMN `appointment_line_index` INTEGER NULL;

-- CreateIndex
CREATE INDEX `service_lines_appointment_id_idx` ON `service_lines`(`appointment_id`);

-- CreateIndex
CREATE UNIQUE INDEX `service_lines_appointment_id_appointment_line_index_key` ON `service_lines`(`appointment_id`, `appointment_line_index`);

-- AddForeignKey
ALTER TABLE `service_lines` ADD CONSTRAINT `service_lines_appointment_id_fkey` FOREIGN KEY (`appointment_id`) REFERENCES `appointments`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
